package netstack

import (
	"errors"
	"fmt"
	"net/netip"
)

// SubnetBits is the size of each Server's container subnet: a /23 of the container range, 128 Servers per Compute and
// 509 containers per Server.
const SubnetBits = 23

// Gateway is the subnet's first address, on fp0: every container's gateway, and the resolver's address.
func Gateway(subnet netip.Prefix) netip.Addr { return subnet.Masked().Addr().Next() }

// ProxySource is the subnet's second address, on fp0: the source of the proxy's connections to containers.
func ProxySource(subnet netip.Prefix) netip.Addr { return Gateway(subnet).Next() }

// ErrFull is a subnet with no address left for another container.
var ErrFull = errors.New("the Server's container subnet has no address left")

// Allocate is the address a container takes: preferred when it is a container address of subnet no other container
// holds, so a Replica keeps its address across its restarts; otherwise the next free one after previous, the address
// given last, starting over at the subnet's end. The address a container just gave up so comes back as late as
// possible: the network documents still name that container for a moment, and the one that drops it would cut off a new
// container at the same address. The network address, fp0's two and the subnet's last address are never given.
func Allocate(subnet netip.Prefix, used map[netip.Addr]bool, preferred, previous netip.Addr) (netip.Addr, error) {
	if !subnet.IsValid() || !subnet.Addr().Is4() {
		return netip.Addr{}, fmt.Errorf("%s is not an IPv4 subnet", subnet)
	}
	first, last := ProxySource(subnet).Next(), lastAddress(subnet)
	given := func(address netip.Addr) bool {
		return address.IsValid() && address.Compare(first) >= 0 && address.Compare(last) < 0
	}
	if given(preferred) && !used[preferred] {
		return preferred, nil
	}
	start := first
	if given(previous) && given(previous.Next()) {
		start = previous.Next()
	}
	for address := start; ; {
		if !used[address] {
			return address, nil
		}
		if address = address.Next(); !given(address) {
			address = first
		}
		if address == start {
			return netip.Addr{}, ErrFull
		}
	}
}

// lastAddress is the subnet's broadcast address.
func lastAddress(subnet netip.Prefix) netip.Addr {
	bytes := subnet.Masked().Addr().As4()
	host := uint32(1)<<(32-subnet.Bits()) - 1
	value := (uint32(bytes[0])<<24 | uint32(bytes[1])<<16 | uint32(bytes[2])<<8 | uint32(bytes[3])) | host
	return netip.AddrFrom4([4]byte{byte(value >> 24), byte(value >> 16), byte(value >> 8), byte(value)})
}
