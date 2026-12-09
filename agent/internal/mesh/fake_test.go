package mesh

import (
	"context"
	"crypto/sha256"
	"errors"
	"net"
	"net/netip"
	"slices"
	"sync"
	"testing"
	"time"

	"golang.zx2c4.com/wireguard/wgctrl/wgtypes"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

// fakeWireGuard is wg0 as the kernel keeps it: ConfigureDevice changes only the peers it names, an address given to
// one peer leaves any other, and a peer updated in place keeps its handshake.
type fakeWireGuard struct {
	mutex   sync.Mutex
	device  *wgtypes.Device
	configs []wgtypes.Config
}

func (f *fakeWireGuard) Device(string) (*wgtypes.Device, error) {
	f.mutex.Lock()
	defer f.mutex.Unlock()
	if f.device == nil {
		return nil, errors.New("no wg0")
	}
	copied := *f.device
	copied.Peers = slices.Clone(f.device.Peers)
	return &copied, nil
}

func (f *fakeWireGuard) ConfigureDevice(_ string, config wgtypes.Config) error {
	f.mutex.Lock()
	defer f.mutex.Unlock()
	f.configs = append(f.configs, config)
	if f.device == nil {
		f.device = &wgtypes.Device{Name: Interface}
	}
	if config.PrivateKey != nil {
		f.device.PrivateKey = *config.PrivateKey
	}
	if config.ListenPort != nil {
		f.device.ListenPort = *config.ListenPort
	}
	for _, change := range config.Peers {
		index := slices.IndexFunc(f.device.Peers, func(peer wgtypes.Peer) bool { return peer.PublicKey == change.PublicKey })
		if change.Remove {
			if index >= 0 {
				f.device.Peers = slices.Delete(f.device.Peers, index, index+1)
			}
			continue
		}
		if index < 0 {
			if change.UpdateOnly {
				continue
			}
			f.device.Peers = append(f.device.Peers, wgtypes.Peer{PublicKey: change.PublicKey})
			index = len(f.device.Peers) - 1
		}
		peer := &f.device.Peers[index]
		if change.Endpoint != nil {
			peer.Endpoint = change.Endpoint
		}
		if change.PersistentKeepaliveInterval != nil {
			peer.PersistentKeepaliveInterval = *change.PersistentKeepaliveInterval
		}
		if change.ReplaceAllowedIPs {
			peer.AllowedIPs = nil
		}
		for _, allowed := range change.AllowedIPs {
			f.take(allowed)
			peer.AllowedIPs = append(peer.AllowedIPs, allowed)
		}
	}
	return nil
}

// take removes an address from every peer, as the kernel does before it gives it to another.
func (f *fakeWireGuard) take(allowed net.IPNet) {
	for index := range f.device.Peers {
		f.device.Peers[index].AllowedIPs = slices.DeleteFunc(f.device.Peers[index].AllowedIPs,
			func(existing net.IPNet) bool { return existing.String() == allowed.String() })
	}
}

func (f *fakeWireGuard) peer(key wgtypes.Key) wgtypes.Peer {
	device, _ := f.Device(Interface)
	for _, peer := range device.Peers {
		if peer.PublicKey == key {
			return peer
		}
	}
	return wgtypes.Peer{}
}

func (f *fakeWireGuard) setEndpoint(key wgtypes.Key, endpoint string) {
	f.mutex.Lock()
	defer f.mutex.Unlock()
	for index := range f.device.Peers {
		if f.device.Peers[index].PublicKey == key {
			f.device.Peers[index].Endpoint = net.UDPAddrFromAddrPort(netip.MustParseAddrPort(endpoint))
		}
	}
}

// fakeLink creates wg0 in its fakeWireGuard, as `ip link add` does in the kernel.
type fakeLink struct {
	mutex     sync.Mutex
	wireGuard *fakeWireGuard
	ensured   []netip.Prefix
	removed   int
	routes    []netip.Prefix
}

func (l *fakeLink) Routes(_ context.Context, _ string, routes []netip.Prefix) error {
	l.mutex.Lock()
	defer l.mutex.Unlock()
	l.routes = slices.Clone(routes)
	return nil
}

func (l *fakeLink) Ensure(_ context.Context, _ string, address netip.Prefix, _ int) error {
	l.mutex.Lock()
	defer l.mutex.Unlock()
	l.ensured = append(l.ensured, address)
	l.wireGuard.mutex.Lock()
	defer l.wireGuard.mutex.Unlock()
	if l.wireGuard.device == nil {
		l.wireGuard.device = &wgtypes.Device{Name: Interface}
	}
	return nil
}

func (l *fakeLink) Remove(context.Context, string) error {
	l.mutex.Lock()
	defer l.mutex.Unlock()
	l.removed++
	return nil
}

// testKey is a fixed WireGuard key per name, as the integration tests and the planner's golden documents use.
func testKey(name string) wgtypes.Key {
	sum := sha256.Sum256([]byte("fastploy-mesh-test-" + name))
	key, _ := wgtypes.NewKey(sum[:])
	key[0] &= 248
	key[31] = (key[31] & 127) | 64
	return key
}

func pointer[T any](value T) *T { return &value }

// testSystem is a mesh on fakes, in a temporary directory; answers says which addresses answer a ping.
func testSystem(t *testing.T, answers func(netip.Addr) bool) (*Mesh, *fakeWireGuard, *fakeLink) {
	t.Helper()
	wireGuard := &fakeWireGuard{}
	link := &fakeLink{wireGuard: wireGuard}
	m := &Mesh{Paths: PathsIn(t.TempDir() + "/mesh"), System: System{WireGuard: wireGuard, Link: link, Now: time.Now,
		Ping: func(ctx context.Context, address netip.Addr, timeout time.Duration) (time.Duration, error) {
			if answers(address) {
				return 3 * time.Millisecond, nil
			}
			select {
			case <-ctx.Done():
			case <-time.After(min(timeout, 50*time.Millisecond)):
			}
			return 0, errors.New("no answer")
		}}}
	if _, err := LoadOrCreateKey(m.Paths); err != nil {
		t.Fatal(err)
	}
	return m, wireGuard, link
}

// document is lan1's mesh document of the planner's base stage: the hub DIRECT, lan2 and natb through the hub.
func document() v1.MeshConfig {
	return v1.MeshConfig{
		Self: v1.MeshSelf{Address: "10.192.37.2/24", ListenPort: 51820, Forward: []v1.MeshForward{}},
		Peers: []v1.MeshPeer{
			{Server: "hub", PublicKey: testKey("hub").PublicKey().String(), Path: PathDirect,
				Endpoint: pointer("198.51.100.1:51820"), AllowedIPs: []string{"10.192.37.1/32", "10.192.37.3/32",
					"10.192.37.4/32"}, Keepalive: pointer(25)},
			{Server: "lan2", PublicKey: testKey("lan2").PublicKey().String(), Path: PathHub, Via: pointer("hub"),
				AllowedIPs: []string{}},
			{Server: "natb", PublicKey: testKey("natb").PublicKey().String(), Path: PathHub, Via: pointer("hub"),
				AllowedIPs: []string{}},
		},
	}
}
