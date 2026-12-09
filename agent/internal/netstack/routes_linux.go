package netstack

import (
	"fmt"
	"net"
	"net/netip"
	"strings"

	"github.com/vishvananda/netlink"
)

// inUse are the container addresses routed to a container's host end: the kernel's routes are the allocation, so a
// container that is gone frees its address with its veth, and a restarted Agent finds every one its containers hold.
func inUse(host *netlink.Handle) (map[netip.Addr]bool, error) {
	links, err := host.LinkList()
	if err != nil {
		return nil, err
	}
	used := map[netip.Addr]bool{}
	for _, link := range links {
		if !strings.HasPrefix(link.Attrs().Name, HostPrefix) {
			continue
		}
		routes, err := host.RouteList(link, netlink.FAMILY_V4)
		if err != nil {
			return nil, err
		}
		for _, route := range routes {
			if route.Dst == nil {
				continue
			}
			if ones, _ := route.Dst.Mask.Size(); ones == 32 {
				address, _ := netip.AddrFromSlice(route.Dst.IP.To4())
				used[address] = true
			}
		}
	}
	return used, nil
}

// routeHost routes the container's address to its host end, with fp0's gateway as the source of the Server's own
// packets to it, and pins the container's MAC address: the host never asks for it.
func routeHost(host *netlink.Handle, link netlink.Link, address, gateway netip.Addr, mac net.HardwareAddr) error {
	index := link.Attrs().Index
	if err := host.RouteReplace(&netlink.Route{LinkIndex: index, Dst: hostNet(address), Scope: netlink.SCOPE_LINK,
		Src: gateway.AsSlice()}); err != nil {
		return fmt.Errorf("the route to %s: %w", address, err)
	}
	return host.NeighSet(&netlink.Neigh{LinkIndex: index, Family: netlink.FAMILY_V4, State: netlink.NUD_PERMANENT,
		IP: address.AsSlice(), HardwareAddr: mac})
}

// routeContainer gives the container its address as a /32, a route to the gateway on eth0 and its default route
// through it, and pins the gateway to the host end's MAC address: no other host shares its link, and nothing answers
// ARP for it.
func routeContainer(container *netlink.Handle, link netlink.Link, address, gateway netip.Addr, mac net.HardwareAddr) error {
	index := link.Attrs().Index
	if err := container.AddrAdd(link, &netlink.Addr{IPNet: hostNet(address)}); err != nil {
		return fmt.Errorf("the address %s: %w", address, err)
	}
	if err := container.LinkSetUp(link); err != nil {
		return err
	}
	if err := container.NeighSet(&netlink.Neigh{LinkIndex: index, Family: netlink.FAMILY_V4, State: netlink.NUD_PERMANENT,
		IP: gateway.AsSlice(), HardwareAddr: mac}); err != nil {
		return fmt.Errorf("the gateway's neighbour: %w", err)
	}
	if err := container.RouteReplace(&netlink.Route{LinkIndex: index, Dst: hostNet(gateway), Scope: netlink.SCOPE_LINK}); err != nil {
		return fmt.Errorf("the route to the gateway: %w", err)
	}
	if err := container.RouteReplace(&netlink.Route{LinkIndex: index, Gw: gateway.AsSlice()}); err != nil {
		return fmt.Errorf("the default route: %w", err)
	}
	return nil
}
