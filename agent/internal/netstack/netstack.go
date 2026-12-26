// Package netstack is the container network on a Server. Each container's network namespace
// gets a routed veth, eth0 inside and fpc<id> on the host, with an address of the Server's container subnet, the /23 of
// 10.42.0.0/16 the control plane allocated it and the mesh document carries. No bridge joins containers and no CNI
// binary runs: the Agent makes the links, addresses and routes with netlink. The dummy link fp0 holds the subnet's
// first two addresses: the containers' gateway (the resolver's) and the proxy's source. The mesh routes the
// other Servers' subnets into wg0, so containers reach each other with their own addresses; the firewall drops a
// container's packet from any other source and masquerades only what leaves the Compute (agent/internal/firewall).
package netstack

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"net"
	"net/netip"
	"sync"

	"github.com/fastploy/fastploy/agent/internal/mesh"
)

const (
	// HostPrefix starts every container's host end; the firewall trusts containers on these interfaces only.
	HostPrefix = "fpc"
	// MTU is every veth's, wg0's: a container's packet crosses the mesh unfragmented on a 1,340-byte underlay.
	MTU = mesh.MTU
	// FP0 is the dummy link that holds the Server's first two container addresses.
	FP0 = "fp0"
	// containerInterface is the container's end.
	containerInterface = "eth0"
)

// HostName is a container's host end: fpc and 12 hex digits of its ID's SHA-256, within an interface name's 15
// characters for any Replica ID.
func HostName(id string) string {
	sum := sha256.Sum256([]byte(id))
	return HostPrefix + hex.EncodeToString(sum[:])[:12]
}

// MACs are a container's veth addresses, host end first: locally administered unicast addresses from its ID's
// SHA-256. The veth is made with them, so udev's MACAddressPolicy, which replaces a random address on a new link
// after it appears, keeps them, and each end's static neighbour entry for the other stays right.
func MACs(id string) (host, container net.HardwareAddr) {
	sum := sha256.Sum256([]byte("fastploy-veth " + id))
	host = append(net.HardwareAddr{0x02}, sum[0:5]...)
	container = append(net.HardwareAddr{0x02}, sum[5:10]...)
	if host.String() == container.String() {
		container[5] ^= 0x01
	}
	return host, container
}

// Stack attaches containers to the Server's container network.
type Stack struct {
	// Subnet is the Server's container subnet, invalid before the control plane allocated one.
	Subnet func() (netip.Prefix, error)
	// Host is the network namespace fp0, the host ends and their routes live in: the Agent's own when empty, a
	// Server's namespace in the tests.
	Host string
	// Named are the containers' addresses the applied network document names (Private.Named); nil names none.
	Named func() map[netip.Addr]bool
	// ResolvPath is the containers' resolv.conf, SystemResolvConf when empty.
	ResolvPath string

	// mu makes allocations one at a time.
	mu sync.Mutex
	// previous is the address given last to a container that kept none, invalid before the Agent's first.
	previous netip.Addr
}

// ErrNoSubnet is a Server the control plane has not allocated a container subnet yet.
var ErrNoSubnet = errors.New("this Server has no container subnet yet")

// System is the running Server's: its subnet is the one of the mesh document wg0 runs.
func System() *Stack {
	paths := mesh.SystemPaths()
	return &Stack{Subnet: func() (netip.Prefix, error) { return SubnetOf(paths) }}
}

// SubnetOf is the container subnet of the mesh document applied in paths, invalid before one carries it.
func SubnetOf(paths mesh.Paths) (netip.Prefix, error) {
	state, err := mesh.LoadState(paths)
	if err != nil || state == nil || state.Document.Self.ContainerSubnet == nil {
		return netip.Prefix{}, err
	}
	return netip.ParsePrefix(*state.Document.Self.ContainerSubnet)
}
