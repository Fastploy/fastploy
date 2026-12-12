package mesh

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/netip"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"golang.zx2c4.com/wireguard/wgctrl/wgtypes"

	"github.com/fastploy/fastploy/agent/internal/firewall"
	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

var ctx = context.Background()

func everyone(netip.Addr) bool { return true }

func TestApplyBringsUpWg0AndKeepsTheDocument(t *testing.T) {
	m, wireGuard, link := testSystem(t, everyone)
	reverted, err := m.Apply(ctx, "sha256:1", document())
	if err != nil || len(reverted) != 0 {
		t.Fatalf("reverted %v: %v", reverted, err)
	}
	key, _ := LoadKey(m.Paths)
	device, _ := wireGuard.Device(Interface)
	if device.PrivateKey != key || device.ListenPort != 51820 || len(device.Peers) != 1 ||
		link.ensured[0] != netip.MustParsePrefix("10.192.37.2/24") {
		t.Fatalf("device %+v, link %v", device, link.ensured)
	}
	hub := wireGuard.peer(testKey("hub").PublicKey())
	if hub.Endpoint.String() != "198.51.100.1:51820" || hub.PersistentKeepaliveInterval != 25*time.Second ||
		len(hub.AllowedIPs) != 3 {
		t.Fatalf("hub %+v", hub)
	}
	state, err := LoadState(m.Paths)
	if err != nil || state.Revision != "sha256:1" || len(state.Document.Peers) != 3 {
		t.Fatalf("state %+v: %v", state, err)
	}
	info, _ := os.Stat(m.Paths.State)
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("state.json is %v", info.Mode().Perm())
	}
}

// A revision applies without dropping healthy peers. Unchanged peers are not named in the ConfigureDevice call, so the
// kernel keeps their sessions and learned endpoints; a changed one is updated in place.
func TestARevisionLeavesUnchangedPeersAlone(t *testing.T) {
	m, wireGuard, _ := testSystem(t, everyone)
	first := document()
	first.Peers[2] = v1.MeshPeer{Server: "natb", PublicKey: testKey("natb").PublicKey().String(), Path: PathDirect,
		AllowedIPs: []string{"10.192.37.4/32"}}
	first.Peers[0].AllowedIPs = []string{"10.192.37.1/32", "10.192.37.3/32"}
	if _, err := m.Apply(ctx, "sha256:1", first); err != nil {
		t.Fatal(err)
	}
	// natb reached us from where it is: WireGuard learned its endpoint.
	wireGuard.setEndpoint(testKey("natb").PublicKey(), "203.0.113.9:40000")
	second := first
	second.Peers = slices.Clone(first.Peers)
	second.Peers[0].Keepalive = pointer(20)
	wireGuard.configs = nil
	if _, err := m.Apply(ctx, "sha256:2", second); err != nil {
		t.Fatal(err)
	}
	if len(wireGuard.configs) != 1 || len(wireGuard.configs[0].Peers) != 1 {
		t.Fatalf("configs %+v", wireGuard.configs)
	}
	change := wireGuard.configs[0].Peers[0]
	if change.PublicKey != testKey("hub").PublicKey() || !change.UpdateOnly || change.Remove ||
		change.ReplaceAllowedIPs || change.Endpoint != nil {
		t.Fatalf("the hub's change %+v", change)
	}
	if natb := wireGuard.peer(testKey("natb").PublicKey()); natb.Endpoint.String() != "203.0.113.9:40000" {
		t.Fatalf("natb's learned endpoint was lost: %v", natb.Endpoint)
	}
	// The same revision again changes nothing at all.
	wireGuard.configs = nil
	if _, err := m.Apply(ctx, "sha256:2", second); err != nil || len(wireGuard.configs) != 0 {
		t.Fatalf("configs %+v: %v", wireGuard.configs, err)
	}
}

func TestAPeerNoLongerListedIsRemoved(t *testing.T) {
	m, wireGuard, _ := testSystem(t, everyone)
	if _, err := m.Apply(ctx, "sha256:1", document()); err != nil {
		t.Fatal(err)
	}
	revoked := document()
	revoked.Peers = revoked.Peers[1:]
	if _, err := m.Apply(ctx, "sha256:2", revoked); err != nil {
		t.Fatal(err)
	}
	if device, _ := wireGuard.Device(Interface); len(device.Peers) != 0 {
		t.Fatalf("peers %+v", device.Peers)
	}
}

// Moving a pair off the hub moves the other's addresses from the hub's peer to its own in one ConfigureDevice call.
func TestAMoveOffTheHubIsOneCall(t *testing.T) {
	m, wireGuard, _ := testSystem(t, everyone)
	if _, err := m.Apply(ctx, "sha256:1", document()); err != nil {
		t.Fatal(err)
	}
	moved := document()
	moved.Peers[0].AllowedIPs = []string{"10.192.37.1/32", "10.192.37.4/32"}
	moved.Peers[1] = v1.MeshPeer{Server: "lan2", PublicKey: testKey("lan2").PublicKey().String(), Path: PathLAN,
		Endpoint: pointer("192.168.1.11:51820"), Via: pointer("hub"), RevertAfter: pointer(30),
		AllowedIPs: []string{"10.192.37.3/32"}}
	wireGuard.configs = nil
	reverted, err := m.Apply(ctx, "sha256:2", moved)
	if err != nil || len(reverted) != 0 || len(wireGuard.configs) != 1 {
		t.Fatalf("reverted %v, configs %d: %v", reverted, len(wireGuard.configs), err)
	}
	lan2, hub := wireGuard.peer(testKey("lan2").PublicKey()), wireGuard.peer(testKey("hub").PublicKey())
	if len(lan2.AllowedIPs) != 1 || lan2.AllowedIPs[0].String() != "10.192.37.3/32" || len(hub.AllowedIPs) != 2 {
		t.Fatalf("lan2 %v, hub %v", lan2.AllowedIPs, hub.AllowedIPs)
	}
	state, _ := LoadState(m.Paths)
	if peer := state.Document.Peers[1]; peer.RevertAfter != nil || peer.Path != PathLAN {
		t.Fatalf("kept %+v", peer)
	}
}

// A move off the hub whose ping never answers goes back to the hub.
func TestAMoveThatGetsNoAnswerGoesBackToTheHub(t *testing.T) {
	m, wireGuard, _ := testSystem(t, func(address netip.Addr) bool { return address != netip.MustParseAddr("10.192.37.3") })
	if _, err := m.Apply(ctx, "sha256:1", document()); err != nil {
		t.Fatal(err)
	}
	moved := document()
	moved.Peers[0].AllowedIPs = []string{"10.192.37.1/32", "10.192.37.4/32"}
	moved.Peers[1] = v1.MeshPeer{Server: "lan2", PublicKey: testKey("lan2").PublicKey().String(), Path: PathLAN,
		Endpoint: pointer("192.168.1.11:51820"), Via: pointer("hub"), RevertAfter: pointer(1), Keepalive: pointer(25),
		AllowedIPs: []string{"10.192.37.3/32"}}
	clock := &steppingClock{now: time.Date(2026, 12, 4, 12, 0, 0, 0, time.UTC), step: 250 * time.Millisecond}
	m.System.Now = clock.Now
	started := clock.Now()
	reverted, err := m.Apply(ctx, "sha256:2", moved)
	if err != nil {
		t.Fatal(err)
	}
	if elapsed := clock.Now().Sub(started); elapsed < time.Second || elapsed > 2*time.Second {
		t.Fatalf("reverted after %v of its 1 s", elapsed)
	}
	want := []v1.MeshRevert{{Server: "lan2", Path: PathLAN, Endpoint: pointer("192.168.1.11:51820")}}
	if len(reverted) != 1 || reverted[0].Server != want[0].Server || *reverted[0].Endpoint != *want[0].Endpoint {
		t.Fatalf("reverted %+v", reverted)
	}
	lan2, hub := wireGuard.peer(testKey("lan2").PublicKey()), wireGuard.peer(testKey("hub").PublicKey())
	if len(lan2.AllowedIPs) != 0 || len(hub.AllowedIPs) != 3 {
		t.Fatalf("lan2 %v, hub %v", lan2.AllowedIPs, hub.AllowedIPs)
	}
	state, _ := LoadState(m.Paths)
	if peer := state.Document.Peers[1]; peer.Path != PathHub || len(peer.AllowedIPs) != 0 ||
		len(state.Document.Peers[0].AllowedIPs) != 3 || peer.RevertAfter != nil {
		t.Fatalf("kept %+v and hub %v", peer, state.Document.Peers[0].AllowedIPs)
	}
	// What was kept boots: the reverted document is one compile takes.
	if _, err := compile(state.Document); err != nil {
		t.Fatal(err)
	}
}

func swapped(revertAfter int) v1.MeshConfig {
	swap := document()
	swap.Peers[0].Endpoint = pointer("192.168.1.1:51820")
	swap.Peers[0].PreviousEndpoint = pointer("198.51.100.1:51820")
	swap.Peers[0].Path = PathLAN
	swap.Peers[0].RevertAfter = pointer(revertAfter)
	return swap
}

func TestASwapThatAnswersKeepsTheNewEndpoint(t *testing.T) {
	m, wireGuard, _ := testSystem(t, everyone)
	if _, err := m.Apply(ctx, "sha256:1", document()); err != nil {
		t.Fatal(err)
	}
	reverted, err := m.Apply(ctx, "sha256:2", swapped(1))
	if err != nil || len(reverted) != 0 {
		t.Fatalf("reverted %v: %v", reverted, err)
	}
	if hub := wireGuard.peer(testKey("hub").PublicKey()); hub.Endpoint.String() != "192.168.1.1:51820" {
		t.Fatalf("endpoint %v", hub.Endpoint)
	}
}

// A swap to a wrong endpoint reverts within its time, and says so.
func TestASwapToAWrongEndpointReverts(t *testing.T) {
	m, wireGuard, _ := testSystem(t, func(netip.Addr) bool { return false })
	// The trial's time is read from the system's clock, which here moves a quarter second at each reading, so the test
	// sees when the trial gave up on that clock, however slowly the machine runs it.
	clock := &steppingClock{now: time.Date(2026, 12, 4, 12, 0, 0, 0, time.UTC), step: 250 * time.Millisecond}
	m.System.Now = clock.Now
	if _, err := m.Apply(ctx, "sha256:1", document()); err != nil {
		t.Fatal(err)
	}
	started := clock.Now()
	reverted, err := m.Apply(ctx, "sha256:2", swapped(1))
	if err != nil || len(reverted) != 1 || reverted[0].Server != "hub" || *reverted[0].Endpoint != "192.168.1.1:51820" {
		t.Fatalf("reverted %+v: %v", reverted, err)
	}
	if elapsed := clock.Now().Sub(started); elapsed < time.Second || elapsed > 2*time.Second {
		t.Fatalf("reverted after %v of its 1 s", elapsed)
	}
	if hub := wireGuard.peer(testKey("hub").PublicKey()); hub.Endpoint.String() != "198.51.100.1:51820" {
		t.Fatalf("endpoint %v", hub.Endpoint)
	}
	state, _ := LoadState(m.Paths)
	if peer := state.Document.Peers[0]; *peer.Endpoint != "198.51.100.1:51820" || peer.PreviousEndpoint != nil {
		t.Fatalf("kept %+v", peer)
	}
}

// WireGuard moves an endpoint to wherever the peer's packets come from: an answer because the peer reached us at the
// old address does not prove the swap, so the swap is reverted all the same.
func TestASwapUndoneByRoamingStillReverts(t *testing.T) {
	m, wireGuard, _ := testSystem(t, everyone)
	if _, err := m.Apply(ctx, "sha256:1", document()); err != nil {
		t.Fatal(err)
	}
	m.System.Ping = func(context.Context, netip.Addr, time.Duration) (time.Duration, error) {
		wireGuard.setEndpoint(testKey("hub").PublicKey(), "198.51.100.1:51820")
		return time.Millisecond, nil
	}
	reverted, err := m.Apply(ctx, "sha256:2", swapped(1))
	if err != nil || len(reverted) != 1 {
		t.Fatalf("reverted %+v: %v", reverted, err)
	}
}

func TestBootBringsWg0UpFromDiskAlone(t *testing.T) {
	m, wireGuard, link := testSystem(t, everyone)
	// Before the first document: wg0 with its key and port, no peers, no address.
	if err := m.Boot(ctx); err != nil {
		t.Fatal(err)
	}
	if device, _ := wireGuard.Device(Interface); device.ListenPort != 51820 || len(device.Peers) != 0 ||
		link.ensured[0].IsValid() {
		t.Fatalf("device %+v, address %v", device, link.ensured)
	}
	if _, err := m.Apply(ctx, "sha256:1", document()); err != nil {
		t.Fatal(err)
	}
	// A reboot: a new kernel device, the document on disk and no control plane at all.
	rebooted, _, _ := testSystem(t, everyone)
	rebooted.Paths = m.Paths
	if err := rebooted.Boot(ctx); err != nil {
		t.Fatal(err)
	}
	device, _ := rebooted.System.WireGuard.Device(Interface)
	if len(device.Peers) != 1 || device.Peers[0].Endpoint.String() != "198.51.100.1:51820" {
		t.Fatalf("booted %+v", device)
	}
}

func TestBootNeedsTheKeyInstallMade(t *testing.T) {
	m, _, _ := testSystem(t, everyone)
	if err := os.Remove(m.Paths.Key); err != nil {
		t.Fatal(err)
	}
	if err := m.Boot(ctx); err == nil || !strings.Contains(err.Error(), "wg0's key") {
		t.Fatalf("error %v", err)
	}
}

func TestTheKeyIsNeverReplacedAndOnlyItsOwnerReadsIt(t *testing.T) {
	m, _, _ := testSystem(t, everyone)
	first, _ := LoadKey(m.Paths)
	again, err := LoadOrCreateKey(m.Paths)
	if err != nil || again != first {
		t.Fatalf("key replaced: %v", err)
	}
	if err := os.Chmod(m.Paths.Key, 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := LoadKey(m.Paths); err == nil {
		t.Fatal("a key others can read was taken")
	}
}

func TestDocumentsWireGuardWouldMisreadAreRefused(t *testing.T) {
	for name, change := range map[string]func(*v1.MeshConfig){
		"an address in two peers": func(d *v1.MeshConfig) {
			d.Peers[1].Path, d.Peers[1].Via, d.Peers[1].AllowedIPs = PathDirect, nil, []string{"10.192.37.1/32"}
		},
		"a key twice":                func(d *v1.MeshConfig) { d.Peers[2].PublicKey = d.Peers[1].PublicKey },
		"a hub peer with addresses":  func(d *v1.MeshConfig) { d.Peers[1].AllowedIPs = []string{"10.192.37.3/32"} },
		"a relay peer with endpoint": func(d *v1.MeshConfig) { d.Peers[1].Path, d.Peers[1].Endpoint = PathRelay, pointer("192.0.2.1:51820") },
		"an unknown path":            func(d *v1.MeshConfig) { d.Peers[1].Path = "TUNNEL" },
		"an IPv6 endpoint":           func(d *v1.MeshConfig) { d.Peers[0].Endpoint = pointer("[2001:db8::1]:51820") },
		"a host address as network":  func(d *v1.MeshConfig) { d.Peers[0].AllowedIPs = []string{"10.192.37.1/24"} },
		"a bad key":                  func(d *v1.MeshConfig) { d.Peers[0].PublicKey = "not a key" },
		"a swap without endpoint": func(d *v1.MeshConfig) {
			d.Peers[0].Endpoint, d.Peers[0].PreviousEndpoint, d.Peers[0].RevertAfter = nil, pointer("192.0.2.1:51820"), pointer(15)
		},
		"revertAfter alone":           func(d *v1.MeshConfig) { d.Peers[0].RevertAfter = pointer(15) },
		"a previous endpoint alone":   func(d *v1.MeshConfig) { d.Peers[0].PreviousEndpoint = pointer("192.0.2.1:51820") },
		"a move to a hub not a peer":  func(d *v1.MeshConfig) { moveLan2(d, "natb") },
		"a trial without its address": func(d *v1.MeshConfig) { moveLan2(d, "hub"); d.Peers[1].AllowedIPs = []string{"10.42.6.0/23"} },
		"a forward that is not IPv4":  func(d *v1.MeshConfig) { d.Self.Forward = []v1.MeshForward{{From: "fd00::/64", To: "10.0.0.0/8"}} },
		"listen port 0":               func(d *v1.MeshConfig) { d.Self.ListenPort = 0 },
		"a container subnet as host":  func(d *v1.MeshConfig) { d.Self.ContainerSubnet = pointer("10.42.6.1/23") },
		"an IPv6 container subnet":    func(d *v1.MeshConfig) { d.Self.ContainerSubnet = pointer("fd00:42::/64") },
	} {
		t.Run(name, func(t *testing.T) {
			bad := document()
			bad.Peers = slices.Clone(bad.Peers)
			change(&bad)
			if _, err := compile(bad); err == nil {
				t.Fatal("refused nothing")
			}
		})
	}
}

func moveLan2(d *v1.MeshConfig, via string) {
	d.Peers[0].AllowedIPs = []string{"10.192.37.1/32", "10.192.37.4/32"}
	d.Peers[1] = v1.MeshPeer{Server: "lan2", PublicKey: testKey("lan2").PublicKey().String(), Path: PathLAN,
		Endpoint: pointer("192.168.1.11:51820"), Via: pointer(via), RevertAfter: pointer(30),
		AllowedIPs: []string{"10.192.37.3/32"}}
}

// Handshakes are the mesh's health, reported per peer by name with the round trip over wg0.
func TestTheReportNamesEachPeerWithItsHandshake(t *testing.T) {
	m, wireGuard, _ := testSystem(t, everyone)
	if _, err := m.Apply(ctx, "sha256:1", document()); err != nil {
		t.Fatal(err)
	}
	handshake := time.Date(2026, 12, 2, 9, 59, 12, 500, time.UTC)
	wireGuard.device.Peers[0].LastHandshakeTime = handshake
	wireGuard.device.Peers[0].ReceiveBytes, wireGuard.device.Peers[0].TransmitBytes = 2048, 1024
	// A peer no document names is never reported under a blank name.
	wireGuard.device.Peers = append(wireGuard.device.Peers, wgtypes.Peer{PublicKey: testKey("stranger").PublicKey()})
	probe := v1.ProbeReceipt{Nonce: "q8Zt3vN1xR5bL0wK7mJ2cA", ReceivedAt: handshake}
	report, err := m.Report(ctx, []v1.ProbeReceipt{probe})
	if err != nil {
		t.Fatal(err)
	}
	if len(report.Peers) != 1 || report.Peers[0].Server != "hub" || !report.Peers[0].LastHandshakeAt.Equal(handshake.Truncate(time.Second)) ||
		report.Peers[0].RxBytes != 2048 || *report.Peers[0].RTTMicros != 3000 || *report.AppliedRevision != "sha256:1" ||
		len(report.Probes) != 1 {
		t.Fatalf("report %+v", report)
	}
	encoded, err := v1.Encode(report)
	if err != nil || v1.Decode(encoded, new(v1.MeshReport)) != nil {
		t.Fatalf("not a protocol 1 report: %v", err)
	}
}

func TestOnlyTheProbesDatagramIsAProbe(t *testing.T) {
	nonce := []byte("0123456789abcdef")
	payload := append([]byte(probeMagic), nonce...)
	udp := func(port uint16, body []byte) []byte {
		return append([]byte{0x9c, 0x40, byte(port >> 8), byte(port), 0, byte(8 + len(body)), 0, 0}, body...)
	}
	ipv4 := func(protocol byte, rest []byte) []byte {
		return append([]byte{0x45, 0, 0, 0, 0, 0, 0, 0, 64, protocol, 0, 0, 192, 0, 2, 1, 198, 51, 100, 1}, rest...)
	}
	ipv6 := append(append([]byte{0x60, 0, 0, 0, 0, 0, udpProtocol, 64}, make([]byte, 32)...), udp(ListenPort, payload)...)
	want := base64.RawURLEncoding.EncodeToString(nonce)
	for name, packet := range map[string][]byte{"IPv4": ipv4(udpProtocol, udp(ListenPort, payload)), "IPv6": ipv6} {
		if got, ok := ProbeNonce(packet); !ok || got != want || len(got) != 22 {
			t.Errorf("%s: %q %v", name, got, ok)
		}
	}
	for name, packet := range map[string][]byte{
		"another port":    ipv4(udpProtocol, udp(51821, payload)),
		"TCP":             ipv4(6, udp(ListenPort, payload)),
		"another magic":   ipv4(udpProtocol, udp(ListenPort, append([]byte("FPPROBE2"), nonce...))),
		"a short nonce":   ipv4(udpProtocol, udp(ListenPort, payload[:20])),
		"a short header":  {0x45, 0, 0},
		"nothing":         {},
		"another version": {0x55},
	} {
		if _, ok := ProbeNonce(packet); ok {
			t.Errorf("%s was taken for a probe", name)
		}
	}
}

func TestServiceAnswersRevertsAndReportsProbesOnceWelcomed(t *testing.T) {
	m, _, _ := testSystem(t, everyone)
	sent := make(chan v1.MeshReport, 4)
	service := NewService(m, func(_ context.Context, body []byte) error {
		var report v1.MeshReport
		if err := v1.Decode(body, &report); err != nil {
			t.Error(err)
		}
		sent <- report
		return nil
	})
	revision := "sha256:1"
	payload := document()
	outcome := service.Execute(ctx, v1.Work{Revision: &revision}, &payload)
	if result, ok := outcome.Data.(v1.MeshConfigResult); outcome.State != v1.ResultSucceeded || !ok || result.Reverted == nil {
		t.Fatalf("outcome %+v", outcome)
	}
	running, stop := context.WithCancel(ctx)
	defer stop()
	welcomed := make(chan struct{})
	go service.Run(running, welcomed)
	service.Expect(ctx, v1.Work{}, &v1.MeshProbe{Nonces: []string{"q8Zt3vN1xR5bL0wK7mJ2cA"}})
	service.Probe(v1.ProbeReceipt{Nonce: "q8Zt3vN1xR5bL0wK7mJ2cA", ReceivedAt: time.Now().UTC().Truncate(time.Second)})
	select {
	case <-sent:
		t.Fatal("reported before the first welcome")
	case <-time.After(100 * time.Millisecond):
	}
	close(welcomed)
	deadline := time.After(5 * time.Second)
	for {
		select {
		case report := <-sent:
			if len(report.Probes) == 1 && *report.AppliedRevision == revision {
				return
			}
		case <-deadline:
			t.Fatal("the probe's nonce was never reported")
		}
	}
}

func TestIPLinkCreatesWg0OnceAndKeepsOnlyItsAddress(t *testing.T) {
	var ran []string
	exists := false
	link := IPLink{Run: func(_ context.Context, name string, args ...string) ([]byte, error) {
		command := strings.Join(append([]string{name}, args...), " ")
		ran = append(ran, command)
		switch {
		case command == "ip link show dev wg0" && !exists:
			return nil, os.ErrNotExist
		case strings.HasPrefix(command, "ip link add"):
			exists = true
		case strings.HasPrefix(command, "ip -4 -o address show"):
			return []byte("7: wg0    inet 10.192.37.9/24 scope global wg0\\       valid_lft forever\n" +
				"7: wg0    inet 10.192.37.2/24 scope global wg0\n"), nil
		}
		return nil, nil
	}}
	if err := link.Ensure(ctx, "wg0", netip.MustParsePrefix("10.192.37.2/24"), MTU); err != nil {
		t.Fatal(err)
	}
	want := []string{"ip link show dev wg0", "ip link add dev wg0 type wireguard", "ip -4 -o address show dev wg0",
		"ip address del 10.192.37.9/24 dev wg0", "ip link set dev wg0 mtu 1280 up"}
	if !slices.Equal(ran, want) {
		t.Fatalf("ran %v", ran)
	}
	ran = nil
	if err := link.Remove(ctx, "wg0"); err != nil || !slices.Contains(ran, "ip link delete dev wg0") {
		t.Fatalf("ran %v: %v", ran, err)
	}
	exists = false
	ran = nil
	if err := link.Remove(ctx, "wg0"); err != nil || len(ran) != 1 {
		t.Fatalf("removing a missing wg0 ran %v: %v", ran, err)
	}
}

// Every document the control plane's planner writes for the integration tests' topology (its golden files) is one the
// Agent takes.
func TestThePlannersDocumentsAreOnesTheAgentTakes(t *testing.T) {
	files, err := filepath.Glob(filepath.Join("testdata", "planned", "*", "*.json"))
	if err != nil || len(files) != 20 {
		t.Fatalf("%d golden documents: %v", len(files), err)
	}
	for _, file := range files {
		data, err := os.ReadFile(file)
		if err != nil {
			t.Fatal(err)
		}
		var planned struct {
			Revision string        `json:"revision"`
			Payload  v1.MeshConfig `json:"payload"`
		}
		if err := json.Unmarshal(data, &planned); err != nil || !strings.HasPrefix(planned.Revision, "sha256:") {
			t.Fatalf("%s: %v", file, err)
		}
		if _, err := compile(planned.Payload); err != nil {
			t.Errorf("%s: %v", file, err)
		}
	}
}

// A move off the hub toward a public Server is probed from both sides, but only the NAT side has the endpoint: the
// public side's probe peer has none, and must still be a WireGuard peer, or no handshake ever completes.
func TestAProbePeerIsAWireGuardPeerWithOrWithoutAnEndpoint(t *testing.T) {
	m, wireGuard, _ := testSystem(t, everyone)
	probing := document()
	probing.Peers[1].Probe = true
	probing.Peers[1].Keepalive = pointer(25)
	if _, err := m.Apply(ctx, "sha256:1", probing); err != nil {
		t.Fatal(err)
	}
	lan2 := wireGuard.peer(testKey("lan2").PublicKey())
	if lan2.PublicKey != testKey("lan2").PublicKey() || len(lan2.AllowedIPs) != 0 || lan2.Endpoint != nil {
		t.Fatalf("the probe peer %+v", lan2)
	}
	// Without the mark, a HUB peer is no WireGuard peer, and one with an endpoint is refused.
	unmarked := document()
	unmarked.Peers[1].Endpoint = pointer("192.168.1.11:51820")
	if _, err := compile(unmarked); err == nil {
		t.Fatal("a HUB peer with an endpoint but no probe mark was taken")
	}
}

// WireGuard routes by the longest prefix across peers, so overlapping AllowedIPs, or a peer claiming this Server's own
// address, would quietly steal traffic.
func TestOverlappingAllowedIPsAndTheServersOwnAddressAreRefused(t *testing.T) {
	overlap := document()
	overlap.Peers[2] = v1.MeshPeer{Server: "natb", PublicKey: testKey("natb").PublicKey().String(), Path: PathDirect,
		AllowedIPs: []string{"10.192.37.4/30"}}
	if _, err := compile(overlap); err == nil || !strings.Contains(err.Error(), "overlaps") {
		t.Fatalf("overlapping AllowedIPs: %v", err)
	}
	own := document()
	own.Peers[0].AllowedIPs = append(own.Peers[0].AllowedIPs, "10.192.37.2/32")
	if _, err := compile(own); err == nil || !strings.Contains(err.Error(), "own address") {
		t.Fatalf("this Server's own address: %v", err)
	}
}

// An Agent stopped in the middle of a trial sets the trial back before it stops, so wg0 never keeps an unproven change
// that the document on disk does not describe.
func TestAStopDuringATrialRevertsIt(t *testing.T) {
	m, wireGuard, _ := testSystem(t, func(netip.Addr) bool { return false })
	if _, err := m.Apply(ctx, "sha256:1", document()); err != nil {
		t.Fatal(err)
	}
	stopping, stop := context.WithTimeout(ctx, 300*time.Millisecond)
	defer stop()
	// The unsaved document changes more than its trial: all of it goes back to the saved one.
	unsaved := swapped(15)
	unsaved.Peers[0].Keepalive = pointer(20)
	if _, err := m.Apply(stopping, "sha256:2", unsaved); err == nil {
		t.Fatal("a trial cut short succeeded")
	}
	if hub := wireGuard.peer(testKey("hub").PublicKey()); hub.Endpoint.String() != "198.51.100.1:51820" ||
		hub.PersistentKeepaliveInterval != 25*time.Second {
		t.Fatalf("the unsaved document outlived the stop: %+v", hub)
	}
	if state, _ := LoadState(m.Paths); state.Revision != "sha256:1" {
		t.Fatalf("kept revision %s", state.Revision)
	}
}

// The Server's address, the container subnet and the hub's forwarding are set whenever the firewall does not hold the
// document's, whatever the mesh's own file says: a firewall reinstalled with an empty state gets them back.
func TestTheFirewallsNetworkFollowsItsState(t *testing.T) {
	m, _, _ := testSystem(t, everyone)
	var firewallState firewall.Network
	sets := 0
	m.System.SetNetwork = func(_ context.Context, network firewall.Network) error {
		sets++
		firewallState = network
		return nil
	}
	m.System.Network = func() (firewall.Network, error) { return firewallState, nil }
	hub := document()
	hub.Self.Forward = []v1.MeshForward{{From: "10.192.37.3/32", To: "10.192.37.4/32"}}
	for range 2 {
		if _, err := m.Apply(ctx, "sha256:1", hub); err != nil {
			t.Fatal(err)
		}
	}
	firewallState = firewall.Network{}
	if _, err := m.Apply(ctx, "sha256:1", hub); err != nil || sets != 2 {
		t.Fatalf("set %d times: %v", sets, err)
	}
	hub.Self.ContainerSubnet = pointer("10.42.2.0/23")
	if _, err := m.Apply(ctx, "sha256:2", hub); err != nil || sets != 3 || firewallState.ContainerSubnet != "10.42.2.0/23" ||
		!slices.Equal(firewallState.Forward, hub.Self.Forward) {
		t.Fatalf("set %d times, the firewall holds %+v: %v", sets, firewallState, err)
	}
	// A firewall from before it held the Server's address gets it from the next document, and when the Agent starts.
	firewallState.Address = ""
	if _, err := m.Apply(ctx, "sha256:2", hub); err != nil || sets != 4 || firewallState.Address != "10.192.37.2" {
		t.Fatalf("set %d times, the firewall holds %+v: %v", sets, firewallState, err)
	}
	firewallState.Address = ""
	if err := m.SyncNetwork(ctx); err != nil || sets != 5 || firewallState.Address != "10.192.37.2" {
		t.Fatalf("set %d times at start, the firewall holds %+v: %v", sets, firewallState, err)
	}
	if err := m.SyncNetwork(ctx); err != nil || sets != 5 {
		t.Fatalf("set %d times by a second start: %v", sets, err)
	}
}

// Every peer's container subnet is routed into wg0, its mesh address is not (wg0's own network holds it), and a
// network overlapping the Server's own container subnet or the mesh's network is refused.
func TestThePeersContainerSubnetsAreRoutedIntoWg0(t *testing.T) {
	m, _, link := testSystem(t, everyone)
	routed := document()
	routed.Self.ContainerSubnet = pointer("10.42.0.0/23")
	routed.Peers[0].AllowedIPs = append(routed.Peers[0].AllowedIPs, "10.42.2.0/23", "10.42.6.0/23")
	if _, err := m.Apply(ctx, "sha256:1", routed); err != nil {
		t.Fatal(err)
	}
	if want := []netip.Prefix{netip.MustParsePrefix("10.42.2.0/23"), netip.MustParsePrefix("10.42.6.0/23")}; !slices.Equal(link.routes, want) {
		t.Fatalf("routes %v, want %v", link.routes, want)
	}
	for name, allowed := range map[string]string{"its own subnet": "10.42.1.0/24", "the mesh": "10.192.0.0/16"} {
		refused := document()
		refused.Self.ContainerSubnet = pointer("10.42.0.0/23")
		refused.Peers[0].AllowedIPs = append(refused.Peers[0].AllowedIPs, allowed)
		if _, err := m.Apply(ctx, "sha256:2", refused); err == nil {
			t.Errorf("a peer's network overlapping %s was routed", name)
		}
	}
	outside := document()
	outside.Self.ContainerSubnet = pointer("10.43.0.0/23")
	if _, err := m.Apply(ctx, "sha256:3", outside); err == nil {
		t.Error("a container subnet outside the container range was accepted")
	}
}

// Anyone can send UDP datagrams starting with FPPROBE1. Only a nonce the control plane announced over the session is
// reported, so a flood of spoofed probes cannot push the real one out of the report.
func TestOnlyAnnouncedNoncesAreReportedWhateverFloodsIn(t *testing.T) {
	m, _, _ := testSystem(t, everyone)
	sent := make(chan v1.MeshReport, 8)
	service := NewService(m, func(_ context.Context, body []byte) error {
		var report v1.MeshReport
		if err := v1.Decode(body, &report); err != nil {
			t.Error(err)
		}
		sent <- report
		return nil
	})
	real := "cmVhbC1ub25jZS0xMjM0NQ"
	if outcome := service.Expect(ctx, v1.Work{}, &v1.MeshProbe{Nonces: []string{real}}); outcome.State != v1.ResultSucceeded {
		t.Fatalf("outcome %+v", outcome)
	}
	now := time.Now().UTC().Truncate(time.Second)
	for index := range 500 {
		service.Probe(v1.ProbeReceipt{Nonce: fmt.Sprintf("spoofed-%014d", index), ReceivedAt: now})
	}
	service.Probe(v1.ProbeReceipt{Nonce: real, ReceivedAt: now})
	// The same nonce again (a replayed datagram) is reported once.
	service.Probe(v1.ProbeReceipt{Nonce: real, ReceivedAt: now})
	running, stop := context.WithCancel(ctx)
	defer stop()
	welcomed := make(chan struct{})
	close(welcomed)
	go service.Run(running, welcomed)
	deadline := time.After(5 * time.Second)
	for {
		select {
		case report := <-sent:
			if len(report.Probes) == 0 {
				continue
			}
			if len(report.Probes) != 1 || report.Probes[0].Nonce != real {
				t.Fatalf("reported %d nonces, the first %q", len(report.Probes), report.Probes[0].Nonce)
			}
			return
		case <-deadline:
			t.Fatal("the announced nonce was never reported")
		}
	}
}

// steppingClock moves by step at each reading: a trial's time measured on it does not depend on how fast the machine
// runs the test.
type steppingClock struct {
	mu   sync.Mutex
	now  time.Time
	step time.Duration
}

func (c *steppingClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.now = c.now.Add(c.step)
	return c.now
}
