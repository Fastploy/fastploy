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
// given last, starting over at the subnet's end. An address named by the network document (named) is given only when
// nothing else is left: when its container just ended, the document that drops it would cut off a new container there.
// The network address, fp0's two and the subnet's last address are never given.
func Allocate(subnet netip.Prefix, used, named map[netip.Addr]bool, preferred, previous netip.Addr) (
	netip.Addr, error) {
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
	address, fallback := first, netip.Addr{}
	if given(previous) {
		address = previous.Next()
	}
	for range 1 << (32 - subnet.Bits()) {
		if !given(address) {
			address = first
		}
		if given(address) && !used[address] {
			if !named[address] {
				return address, nil
			}
			if !fallback.IsValid() {
				fallback = address
			}
		}
		address = address.Next()
	}
	if fallback.IsValid() {
		return fallback, nil
	}
	return netip.Addr{}, ErrFull
}

// lastAddress is the subnet's broadcast address.
func lastAddress(subnet netip.Prefix) netip.Addr {
	bytes := subnet.Masked().Addr().As4()
	host := uint32(1)<<(32-subnet.Bits()) - 1
	value := (uint32(bytes[0])<<24 | uint32(bytes[1])<<16 | uint32(bytes[2])<<8 | uint32(bytes[3])) | host
	return netip.AddrFrom4([4]byte{byte(value >> 24), byte(value >> 16), byte(value >> 8), byte(value)})
}
