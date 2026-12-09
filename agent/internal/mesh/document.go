package mesh

import (
	"errors"
	"fmt"
	"maps"
	"net/netip"
	"slices"
	"time"

	"golang.zx2c4.com/wireguard/wgctrl/wgtypes"

	"github.com/fastploy/fastploy/agent/internal/firewall"
	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

// The paths of a mesh document's peers.
const (
	PathLAN    = "LAN"
	PathDirect = "DIRECT"
	PathHub    = "HUB"
	PathRelay  = "RELAY"
)

// wanted is one WireGuard peer as a document wants it on wg0.
type wanted struct {
	server string
	key    wgtypes.Key
	// endpoint is left as wg0 has it when invalid: the other side initiates, and WireGuard learns its address.
	endpoint   netip.AddrPort
	allowedIPs []netip.Prefix
	keepalive  time.Duration
}

// owned is an address a peer's AllowedIPs claim, so no other peer's may overlap it.
type owned struct {
	prefix netip.Prefix
	server string
}

// trial is a change the document asks the Agent to check over wg0 and to revert on its own.
type trial struct {
	server string
	path   string
	key    wgtypes.Key
	// address is the peer's own mesh address, which the check pings.
	address netip.Addr
	after   time.Duration
	// endpoint and previous are an endpoint swap's; via is a move off the hub's: the peer its addresses go back to.
	endpoint netip.AddrPort
	previous netip.AddrPort
	via      string
}

func (t trial) swap() bool { return t.previous.IsValid() }

// compiled is a document checked and read into what wg0 needs.
type compiled struct {
	address    netip.Prefix
	listenPort int
	// subnet is this Server's own container subnet (invalid before it has one); routes are every peer's allowed
	// network outside the mesh's own, the other Servers' container subnets, which the Server routes into wg0.
	subnet netip.Prefix
	routes []netip.Prefix
	// peers are the WireGuard peers, in the document's order; keys names every Server the document lists.
	peers  []wanted
	keys   map[string]wgtypes.Key
	trials []trial
}

// compile checks a document and reads it. Anything WireGuard would take silently but not as meant is refused: an
// address in two peers' AllowedIPs (the later peer would take it), a hub that is not a peer, a trial it cannot check.
func compile(document v1.MeshConfig) (compiled, error) {
	address, err := netip.ParsePrefix(document.Self.Address)
	if err != nil || !address.Addr().Is4() {
		return compiled{}, fmt.Errorf("the mesh address %q is not an IPv4 prefix", document.Self.Address)
	}
	if document.Self.ListenPort < 1 || document.Self.ListenPort > 65535 {
		return compiled{}, fmt.Errorf("the listen port %d is out of range", document.Self.ListenPort)
	}
	subnet, err := containerSubnetOf(document.Self.ContainerSubnet)
	if err != nil {
		return compiled{}, err
	}
	for _, forward := range document.Self.Forward {
		if _, err := parsePrefixes([]string{forward.From, forward.To}); err != nil {
			return compiled{}, fmt.Errorf("forwarding: %w", err)
		}
	}
	out := compiled{address: address, listenPort: document.Self.ListenPort, subnet: subnet, keys: map[string]wgtypes.Key{}}
	owners := []owned{}
	paths := map[string]string{}
	for _, peer := range document.Peers {
		item, err := out.add(peer, address, &owners)
		if err != nil {
			return compiled{}, fmt.Errorf("peer %s: %w", peer.Server, err)
		}
		paths[peer.Server] = peer.Path
		if item != nil {
			out.trials = append(out.trials, *item)
		}
	}
	for _, item := range out.trials {
		if item.via != "" && paths[item.via] != PathLAN && paths[item.via] != PathDirect {
			return compiled{}, fmt.Errorf("peer %s: its hub %s is not a LAN or DIRECT peer", item.server, item.via)
		}
	}
	if err := out.route(); err != nil {
		return compiled{}, err
	}
	return out, nil
}

// containers is the Compute's container network, the firewall's ContainerRange.
var containers = netip.MustParsePrefix(firewall.ContainerRange)

// containerSubnetOf reads the Server's own container subnet: a network inside the container range, or none.
func containerSubnetOf(value *string) (netip.Prefix, error) {
	if value == nil {
		return netip.Prefix{}, nil
	}
	prefixes, err := parsePrefixes([]string{*value})
	if err != nil || prefixes[0].Bits() < containers.Bits() || !containers.Contains(prefixes[0].Addr()) {
		return netip.Prefix{}, fmt.Errorf("the container subnet %q is not a network inside %s", *value, containers)
	}
	return prefixes[0], nil
}

// route collects the networks wg0 routes: every peer's allowed network outside the mesh's own, which is on-link. One
// that overlaps this Server's mesh network or its own containers' would take their traffic into wg0, so it is refused.
// A trial moves networks between peers, never in or out of wg0, so the routes stay through it.
func (c *compiled) route() error {
	mesh := c.address.Masked()
	for _, peer := range c.peers {
		for _, prefix := range peer.allowedIPs {
			switch {
			case mesh.Contains(prefix.Addr()) && prefix.Bits() >= mesh.Bits():
				continue
			case prefix.Overlaps(mesh):
				return fmt.Errorf("peer %s: %s overlaps the mesh's network %s", peer.server, prefix, mesh)
			case c.subnet.IsValid() && prefix.Overlaps(c.subnet):
				return fmt.Errorf("peer %s: %s overlaps this Server's container subnet %s", peer.server, prefix, c.subnet)
			}
			c.routes = append(c.routes, prefix)
		}
	}
	return nil
}

// add reads one peer: a WireGuard peer when its path makes it one, and its trial, if any.
func (c *compiled) add(peer v1.MeshPeer, self netip.Prefix, owners *[]owned) (*trial, error) {
	key, err := wgtypes.ParseKey(peer.PublicKey)
	if err != nil {
		return nil, fmt.Errorf("the public key: %w", err)
	}
	if _, taken := c.keys[peer.Server]; taken || slices.Contains(slices.Collect(maps.Values(c.keys)), key) {
		return nil, errors.New("the Server or its key is listed twice")
	}
	c.keys[peer.Server] = key
	endpoint, err := optionalEndpoint(peer.Endpoint)
	if err != nil {
		return nil, err
	}
	allowed, err := parsePrefixes(peer.AllowedIPs)
	if err != nil {
		return nil, err
	}
	for _, prefix := range allowed {
		if prefix.Contains(self.Addr()) {
			return nil, fmt.Errorf("%s holds this Server's own address", prefix)
		}
		for _, other := range *owners {
			if prefix.Overlaps(other.prefix) {
				return nil, fmt.Errorf("%s overlaps %s, which is %s's", prefix, other.prefix, other.server)
			}
		}
		*owners = append(*owners, owned{prefix: prefix, server: peer.Server})
	}
	keepalive := time.Duration(0)
	if peer.Keepalive != nil {
		if *peer.Keepalive < 1 || *peer.Keepalive > 600 {
			return nil, fmt.Errorf("keepalive %d is out of range", *peer.Keepalive)
		}
		keepalive = time.Duration(*peer.Keepalive) * time.Second
	}
	switch {
	case peer.Probe && peer.Path != PathHub:
		return nil, errors.New("only a HUB peer is probed")
	case peer.Path == PathLAN || peer.Path == PathDirect:
	case peer.Probe:
		// A move off the hub being probed: a peer with no addresses yet, with an endpoint on the side that initiates.
		if len(allowed) > 0 {
			return nil, errors.New("a peer probed off the hub has no AllowedIPs yet")
		}
	case peer.Path == PathHub || peer.Path == PathRelay:
		if len(allowed) > 0 || endpoint.IsValid() {
			return nil, fmt.Errorf("a %s peer is no WireGuard peer, so it has no endpoint or AllowedIPs", peer.Path)
		}
		return nil, noTrial(peer)
	default:
		return nil, fmt.Errorf("unknown path %q", peer.Path)
	}
	c.peers = append(c.peers, wanted{server: peer.Server, key: key, endpoint: endpoint, allowedIPs: allowed,
		keepalive: keepalive})
	return trialOf(peer, key, endpoint, allowed, self)
}

func noTrial(peer v1.MeshPeer) error {
	if peer.RevertAfter != nil || peer.PreviousEndpoint != nil {
		return fmt.Errorf("a %s peer cannot be a trial", peer.Path)
	}
	return nil
}

// trialOf reads a peer's trial: an endpoint swap (previousEndpoint) or a move off the hub (via), each with revertAfter.
func trialOf(peer v1.MeshPeer, key wgtypes.Key, endpoint netip.AddrPort, allowed []netip.Prefix,
	self netip.Prefix) (*trial, error) {
	previous, err := optionalEndpoint(peer.PreviousEndpoint)
	if err != nil {
		return nil, fmt.Errorf("the previous endpoint: %w", err)
	}
	if peer.RevertAfter == nil {
		if previous.IsValid() {
			return nil, errors.New("a previous endpoint needs revertAfter")
		}
		return nil, nil
	}
	if *peer.RevertAfter < 1 || *peer.RevertAfter > 600 {
		return nil, fmt.Errorf("revertAfter %d is out of range", *peer.RevertAfter)
	}
	item := trial{server: peer.Server, path: peer.Path, key: key, after: time.Duration(*peer.RevertAfter) * time.Second,
		endpoint: endpoint, previous: previous}
	switch {
	case peer.Path == PathHub:
		return nil, errors.New("a peer probed off the hub is no trial")
	case previous.IsValid() && !endpoint.IsValid():
		return nil, errors.New("an endpoint swap needs the endpoint it swaps to")
	case !previous.IsValid() && peer.Via == nil:
		return nil, errors.New("revertAfter needs a previous endpoint or a hub to go back to")
	case peer.Via != nil:
		item.via = *peer.Via
	}
	for _, prefix := range allowed {
		if prefix.IsSingleIP() && self.Contains(prefix.Addr()) {
			item.address = prefix.Addr()
		}
	}
	if !item.address.IsValid() {
		return nil, errors.New("a trial needs the peer's mesh address in its AllowedIPs, to ping it")
	}
	return &item, nil
}

func optionalEndpoint(value *string) (netip.AddrPort, error) {
	if value == nil {
		return netip.AddrPort{}, nil
	}
	endpoint, err := netip.ParseAddrPort(*value)
	if err != nil || !endpoint.Addr().Is4() || endpoint.Port() == 0 {
		return netip.AddrPort{}, fmt.Errorf("the endpoint %q is not an IPv4 address and port", *value)
	}
	return endpoint, nil
}

func parsePrefixes(values []string) ([]netip.Prefix, error) {
	out := make([]netip.Prefix, 0, len(values))
	for _, value := range values {
		prefix, err := netip.ParsePrefix(value)
		if err != nil || !prefix.Addr().Is4() || prefix != prefix.Masked() {
			return nil, fmt.Errorf("%q is not an IPv4 network", value)
		}
		out = append(out, prefix)
	}
	return out, nil
}
