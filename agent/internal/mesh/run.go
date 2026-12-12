package mesh

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"net/netip"
	"slices"
	"strings"
	"sync"
	"time"

	"golang.zx2c4.com/wireguard/wgctrl/wgtypes"

	"github.com/fastploy/fastploy/agent/internal/firewall"
	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	"github.com/fastploy/fastploy/agent/internal/statefile"
)

// Mesh is this Server's wg0: its files and how it reaches the system. One change runs at a time.
type Mesh struct {
	Paths  Paths
	System System
	lock   sync.Mutex
}

// Apply brings wg0 to the document, runs its trials, and keeps what wg0 then runs. It answers the trials it reverted.
// The hub's forwarding is set after the peers, so a pair moved off the hub is no longer forwarded only once its
// peers no longer send through the hub.
func (m *Mesh) Apply(ctx context.Context, revision string, document v1.MeshConfig) ([]v1.MeshRevert, error) {
	m.lock.Lock()
	defer m.lock.Unlock()
	plan, err := compile(document)
	if err != nil {
		return nil, fmt.Errorf("the mesh document is refused: %w", err)
	}
	key, err := m.key()
	if err != nil {
		return nil, fmt.Errorf("wg0's key: %w", err)
	}
	if err := m.System.bringUp(ctx, key, plan); err != nil {
		return nil, err
	}
	if err := m.network(ctx, document.Self); err != nil {
		return nil, err
	}
	effective, reverted, err := m.System.runTrials(ctx, document, plan)
	if err != nil {
		return nil, errors.Join(err, m.restore(key))
	}
	if err := SaveState(m.Paths, State{Revision: revision, Document: effective}); err != nil {
		return nil, err
	}
	return reverted, nil
}

// key is wg0's, made on first use. While its file is damaged, the one wg0 runs is written back, so the peers notice
// nothing.
func (m *Mesh) key() (wgtypes.Key, error) {
	_, err := LoadKey(m.Paths)
	if errors.Is(err, statefile.ErrDamaged) {
		if device, deviceErr := m.System.WireGuard.Device(Interface); deviceErr == nil && device.PrivateKey != (wgtypes.Key{}) {
			return device.PrivateKey, saveKey(m.Paths, device.PrivateKey)
		}
	}
	return LoadOrCreateKey(m.Paths)
}

// restore brings wg0 back to the document on disk after an Apply that could not finish (the Agent stopping mid-trial),
// so wg0 never keeps an unsaved document, its trials or any other change of it. The next delivery applies it again.
func (m *Mesh) restore(key wgtypes.Key) error {
	state, err := LoadState(m.Paths)
	if err != nil || state == nil {
		return err
	}
	plan, err := compile(state.Document)
	if err != nil {
		return err
	}
	// Its own time: the context that stopped the trials is already done.
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := m.System.bringUp(ctx, key, plan); err != nil {
		return fmt.Errorf("restoring the saved mesh document: %w", err)
	}
	return m.network(ctx, state.Document.Self)
}

// network sets the container subnet and the hub's forwarding when the firewall does not already hold the document's:
// the firewall's own state decides, not the mesh's, so a table rebuilt without them gets them back. The hub's
// forwarding is set after the peers, so a pair moved off the hub is no longer forwarded only once its peers no longer
// send through the hub.
func (m *Mesh) network(ctx context.Context, self v1.MeshSelf) error {
	if m.System.SetNetwork == nil {
		return nil
	}
	wanted := firewall.NetworkOfMesh(self)
	if m.System.Network != nil {
		current, err := m.System.Network()
		if err == nil && current.Address == wanted.Address && current.ContainerSubnet == wanted.ContainerSubnet &&
			(slices.Equal(current.Forward, wanted.Forward) || len(current.Forward) == 0 && len(wanted.Forward) == 0) {
			return nil
		}
	}
	if err := m.System.SetNetwork(ctx, wanted); err != nil {
		return fmt.Errorf("the firewall's container network and forwarding: %w", err)
	}
	return nil
}

// Boot brings wg0 up from the document on disk, without asking the control plane: fastploy-mesh.service runs it
// before the Server's containers start. Before the first document, and while the file is damaged, wg0 comes up with
// its key and port and no peers. Trials are not run again: the document on disk is what worked.
func (m *Mesh) Boot(ctx context.Context) error {
	m.lock.Lock()
	defer m.lock.Unlock()
	key, err := LoadKey(m.Paths)
	if errors.Is(err, statefile.ErrDamaged) {
		key, err = m.key()
	}
	if err != nil {
		return fmt.Errorf("wg0's key: %w", err)
	}
	state, err := m.applied()
	if err != nil {
		return err
	}
	plan := compiled{listenPort: ListenPort}
	if state != nil {
		if plan, err = compile(state.Document); err != nil {
			return fmt.Errorf("%s: %w", m.Paths.State, err)
		}
	}
	return m.System.bringUp(ctx, key, plan)
}

// SyncNetwork holds the firewall to the saved document's network when the Agent starts, so an Agent whose firewall
// keeps more of it, such as the Server's address, sets it without waiting for the next document.
func (m *Mesh) SyncNetwork(ctx context.Context) error {
	m.lock.Lock()
	defer m.lock.Unlock()
	state, err := m.applied()
	if err != nil || state == nil {
		return err
	}
	return m.network(ctx, state.Document.Self)
}

// applied is the document on disk, nil before the first one and while its file is damaged.
func (m *Mesh) applied() (*State, error) {
	state, err := LoadState(m.Paths)
	if errors.Is(err, statefile.ErrDamaged) {
		slog.Error("the mesh document on disk is damaged: wg0 has no peers until Fastploy sends it again", "error", err)
		return nil, nil
	}
	return state, err
}

// Remove deletes wg0: the installer's uninstall, which then removes the mesh's files.
func (m *Mesh) Remove(ctx context.Context) error {
	m.lock.Lock()
	defer m.lock.Unlock()
	return m.System.Link.Remove(ctx, Interface)
}

// Facts are the hello's mesh facts, nil before wg0 has a key and while the key's file is damaged: the control plane
// then keeps the key it knows.
func (m *Mesh) Facts() (*v1.MeshFacts, error) {
	key, err := LoadKey(m.Paths)
	if errors.Is(err, fs.ErrNotExist) || errors.Is(err, statefile.ErrDamaged) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	state, err := LoadState(m.Paths)
	if err != nil && !errors.Is(err, statefile.ErrDamaged) {
		return nil, err
	}
	facts := &v1.MeshFacts{PublicKey: key.PublicKey().String(), ListenPort: ListenPort}
	if state != nil {
		facts.AppliedRevision = &state.Revision
		facts.ListenPort = state.Document.Self.ListenPort
	}
	return facts, nil
}

// Report is the mesh report: each WireGuard peer's last handshake and traffic, its round trip over wg0 (null when it
// did not answer within a second), and probes, the outside probe's nonces the firewall logged since the last report.
// Handshakes are the mesh's health: a peer whose last handshake is under 180 seconds old is healthy.
func (m *Mesh) Report(ctx context.Context, probes []v1.ProbeReceipt) (v1.MeshReport, error) {
	state, err := LoadState(m.Paths)
	if err != nil && !errors.Is(err, statefile.ErrDamaged) {
		return v1.MeshReport{}, err
	}
	report := v1.MeshReport{CollectedAt: m.System.Now().UTC().Truncate(time.Second), Peers: []v1.MeshPeerStatus{},
		Probes: probes}
	if state == nil {
		return report, nil
	}
	report.AppliedRevision = &state.Revision
	device, err := m.System.WireGuard.Device(Interface)
	if err != nil {
		return v1.MeshReport{}, fmt.Errorf("wg0: %w", err)
	}
	names, addresses := peerNames(state.Document)
	known := slices.DeleteFunc(slices.Clone(device.Peers), func(peer wgtypes.Peer) bool { return names[peer.PublicKey] == "" })
	report.Peers = make([]v1.MeshPeerStatus, len(known))
	var wait sync.WaitGroup
	for index, peer := range known {
		report.Peers[index] = status(peer, names[peer.PublicKey])
		if address, ok := addresses[peer.PublicKey]; ok {
			wait.Go(func() {
				if rtt, err := m.System.Ping(ctx, address, pingTimeout); err == nil {
					micros := rtt.Microseconds()
					report.Peers[index].RTTMicros = &micros
				}
			})
		}
	}
	wait.Wait()
	slices.SortFunc(report.Peers, func(a, b v1.MeshPeerStatus) int { return strings.Compare(a.Server, b.Server) })
	return report, nil
}

// peerNames maps each WireGuard peer's key to its Server and to its own mesh address, which its round trip pings.
func peerNames(document v1.MeshConfig) (map[wgtypes.Key]string, map[wgtypes.Key]netip.Addr) {
	names, addresses := map[wgtypes.Key]string{}, map[wgtypes.Key]netip.Addr{}
	self, _ := netip.ParsePrefix(document.Self.Address)
	for _, peer := range document.Peers {
		key, err := wgtypes.ParseKey(peer.PublicKey)
		if err != nil {
			continue
		}
		names[key] = peer.Server
		for _, allowed := range peer.AllowedIPs {
			if prefix, err := netip.ParsePrefix(allowed); err == nil && prefix.IsSingleIP() && self.Contains(prefix.Addr()) {
				addresses[key] = prefix.Addr()
			}
		}
	}
	return names, addresses
}

func status(peer wgtypes.Peer, server string) v1.MeshPeerStatus {
	out := v1.MeshPeerStatus{Server: server, PublicKey: peer.PublicKey.String(), RxBytes: peer.ReceiveBytes,
		TxBytes: peer.TransmitBytes}
	if peer.Endpoint != nil {
		endpoint := peer.Endpoint.AddrPort()
		text := netip.AddrPortFrom(endpoint.Addr().Unmap(), endpoint.Port()).String()
		out.Endpoint = &text
	}
	if !peer.LastHandshakeTime.IsZero() {
		at := peer.LastHandshakeTime.UTC().Truncate(time.Second)
		out.LastHandshakeAt = &at
	}
	return out
}
