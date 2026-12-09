package netstack

import (
	"errors"
	"fmt"
	"net"
	"net/netip"
	"slices"
	"strings"

	"github.com/vishvananda/netlink"
)

// ensureFP0 creates fp0 if it is missing and keeps the subnet's gateway and proxy source as its only addresses, up,
// with the route of the private addresses.
func ensureFP0(host *netlink.Handle, subnet netip.Prefix) error {
	link, err := host.LinkByName(FP0)
	if errors.As(err, &netlink.LinkNotFoundError{}) {
		if err := host.LinkAdd(&netlink.Dummy{LinkAttrs: netlink.LinkAttrs{Name: FP0}}); err != nil {
			return fmt.Errorf("fp0: %w", err)
		}
		link, err = host.LinkByName(FP0)
	}
	if err != nil {
		return fmt.Errorf("fp0: %w", err)
	}
	want := []netip.Addr{Gateway(subnet), ProxySource(subnet)}
	current, err := host.AddrList(link, netlink.FAMILY_V4)
	if err != nil {
		return fmt.Errorf("fp0's addresses: %w", err)
	}
	have := []netip.Addr{}
	for _, address := range current {
		ip, _ := netip.AddrFromSlice(address.IP.To4())
		if ones, _ := address.Mask.Size(); slices.Contains(want, ip) && ones == 32 {
			have = append(have, ip)
			continue
		}
		if err := host.AddrDel(link, &address); err != nil {
			return fmt.Errorf("fp0's address %s: %w", address.IPNet, err)
		}
	}
	for _, address := range want {
		if !slices.Contains(have, address) {
			if err := host.AddrAdd(link, &netlink.Addr{IPNet: hostNet(address)}); err != nil {
				return fmt.Errorf("fp0's address %s: %w", address, err)
			}
		}
	}
	if err := host.LinkSetUp(link); err != nil {
		return err
	}
	// The private addresses' route: a process on the Server reaching one leaves from the gateway, an address every
	// Server routes back over wg0, rather than from the underlay's, which the mesh would drop. Containers' packets are
	// translated before they are routed and never take it.
	private := netip.MustParsePrefix(PrivateRange)
	route := &netlink.Route{LinkIndex: link.Attrs().Index, Dst: &net.IPNet{IP: private.Addr().AsSlice(),
		Mask: net.CIDRMask(private.Bits(), 32)}, Src: Gateway(subnet).AsSlice(), Scope: netlink.SCOPE_LINK}
	if err := host.RouteReplace(route); err != nil {
		return fmt.Errorf("the private addresses' route: %w", err)
	}
	return nil
}

func hostNet(address netip.Addr) *net.IPNet {
	return &net.IPNet{IP: address.AsSlice(), Mask: net.CIDRMask(32, 32)}
}

// remove deletes fp0 and every container's host end, which deletes the veth pair with it.
func remove(host *netlink.Handle) error {
	links, err := host.LinkList()
	if err != nil {
		return err
	}
	var failures []error
	for _, link := range links {
		if name := link.Attrs().Name; name == FP0 || strings.HasPrefix(name, HostPrefix) {
			failures = append(failures, host.LinkDel(link))
		}
	}
	return errors.Join(failures...)
}
