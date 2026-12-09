package mesh

import (
	"context"
	"fmt"
	"net"
	"net/netip"
	"slices"
	"time"

	"golang.zx2c4.com/wireguard/wgctrl/wgtypes"

	"github.com/fastploy/fastploy/agent/internal/firewall"
)

// WireGuard is the part of wgctrl's client the mesh uses; *wgctrl.Client is one.
type WireGuard interface {
	Device(name string) (*wgtypes.Device, error)
	ConfigureDevice(name string, config wgtypes.Config) error
}

// Link creates wg0 and keeps its one address, its MTU and its state up, and the routes into it.
type Link interface {
	Ensure(ctx context.Context, name string, address netip.Prefix, mtu int) error
	Remove(ctx context.Context, name string) error
	// Routes makes the networks routed into the link exactly routes, leaving the link's own network alone.
	Routes(ctx context.Context, name string, routes []netip.Prefix) error
}

// System is how the mesh reaches the Server; SystemOf builds the running one, tests build theirs in a namespace.
type System struct {
	WireGuard WireGuard
	Link      Link
	// Ping sends one echo request over wg0 and waits up to timeout for the answer.
	Ping func(ctx context.Context, address netip.Addr, timeout time.Duration) (time.Duration, error)
	// SetNetwork sets the container subnet and the hub's forwarding in the firewall; nil leaves the firewall alone.
	SetNetwork func(ctx context.Context, network firewall.Network) error
	// Network reads what the firewall holds now; nil means nothing is known, so it is always set.
	Network func() (firewall.Network, error)
	Now     func() time.Time
}

// bringUp creates wg0 if it is missing, gives it the document's address, its key and port, configures its peers, and
// routes the other Servers' container subnets into it, so containers reach containers on other Servers with their own
// addresses.
func (s System) bringUp(ctx context.Context, key wgtypes.Key, document compiled) error {
	if err := s.Link.Ensure(ctx, Interface, document.address, MTU); err != nil {
		return fmt.Errorf("wg0: %w", err)
	}
	device, err := s.WireGuard.Device(Interface)
	if err != nil {
		return fmt.Errorf("wg0: %w", err)
	}
	if config := changes(device, key, document); config != nil {
		if err := s.WireGuard.ConfigureDevice(Interface, *config); err != nil {
			return fmt.Errorf("wg0's peers: %w", err)
		}
	}
	if err := s.Link.Routes(ctx, Interface, document.routes); err != nil {
		return fmt.Errorf("wg0's routes: %w", err)
	}
	return nil
}

// changes is the one ConfigureDevice call that turns device into what document wants, nil when it already is. Peers
// that stay as they are are not named, so their sessions and the addresses WireGuard learned for them are kept; a
// changed peer is updated in place, never removed and added again. Moving an address from one peer to another happens
// in this one call, with ReplaceAllowedIPs on both.
func changes(device *wgtypes.Device, key wgtypes.Key, document compiled) *wgtypes.Config {
	config := wgtypes.Config{ReplacePeers: false}
	changed := false
	if device.PrivateKey != key {
		config.PrivateKey, changed = &key, true
	}
	if device.ListenPort != document.listenPort {
		port := document.listenPort
		config.ListenPort, changed = &port, true
	}
	current := map[wgtypes.Key]wgtypes.Peer{}
	for _, peer := range device.Peers {
		current[peer.PublicKey] = peer
	}
	for _, peer := range document.peers {
		existing, exists := current[peer.key]
		delete(current, peer.key)
		if update, differs := peerChange(existing, exists, peer); differs {
			config.Peers, changed = append(config.Peers, update), true
		}
	}
	for _, gone := range current {
		config.Peers, changed = append(config.Peers, wgtypes.PeerConfig{PublicKey: gone.PublicKey, Remove: true}), true
	}
	if !changed {
		return nil
	}
	return &config
}

// peerChange is the update that makes existing what want says, and whether one is needed.
func peerChange(existing wgtypes.Peer, exists bool, want wanted) (wgtypes.PeerConfig, bool) {
	update := wgtypes.PeerConfig{PublicKey: want.key, UpdateOnly: exists}
	differs := !exists
	if want.endpoint.IsValid() && (existing.Endpoint == nil || existing.Endpoint.AddrPort() != want.endpoint) {
		update.Endpoint, differs = net.UDPAddrFromAddrPort(want.endpoint), true
	}
	if existing.PersistentKeepaliveInterval != want.keepalive || !exists {
		keepalive := want.keepalive
		update.PersistentKeepaliveInterval, differs = &keepalive, true
	}
	if !samePrefixes(existing.AllowedIPs, want.allowedIPs) || !exists {
		update.ReplaceAllowedIPs, update.AllowedIPs, differs = true, ipNets(want.allowedIPs), true
	}
	return update, differs
}

func samePrefixes(current []net.IPNet, want []netip.Prefix) bool {
	if len(current) != len(want) {
		return false
	}
	have := make([]netip.Prefix, 0, len(current))
	for _, network := range current {
		address, _ := netip.AddrFromSlice(network.IP)
		ones, _ := network.Mask.Size()
		have = append(have, netip.PrefixFrom(address.Unmap(), ones))
	}
	for _, prefix := range want {
		if !slices.Contains(have, prefix) {
			return false
		}
	}
	return true
}

func ipNets(prefixes []netip.Prefix) []net.IPNet {
	out := make([]net.IPNet, 0, len(prefixes))
	for _, prefix := range prefixes {
		out = append(out, net.IPNet{IP: prefix.Addr().AsSlice(), Mask: net.CIDRMask(prefix.Bits(), prefix.Addr().BitLen())})
	}
	return out
}
