package netstack

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/netip"

	"github.com/vishvananda/netlink"
)

// Attach connects the container whose network namespace is at namespace: it takes preferred when that address is free,
// the next free address otherwise (Allocate), and answers the address it took. A host end left by the container's
// previous run is deleted first.
func (s *Stack) Attach(_ context.Context, id, namespace string, preferred netip.Addr) (netip.Addr, error) {
	subnet, err := s.Subnet()
	if err != nil {
		return netip.Addr{}, err
	}
	if !subnet.IsValid() {
		return netip.Addr{}, ErrNoSubnet
	}
	host, err := handleIn(s.Host)
	if err != nil {
		return netip.Addr{}, err
	}
	defer host.Close()
	if err := ensureFP0(host, subnet); err != nil {
		return netip.Addr{}, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	name := HostName(id)
	if err := deleteLink(host, name); err != nil {
		return netip.Addr{}, fmt.Errorf("the previous run's veth %s: %w", name, err)
	}
	used, err := inUse(host)
	if err != nil {
		return netip.Addr{}, err
	}
	var named map[netip.Addr]bool
	if s.Named != nil {
		named = s.Named()
	}
	address, err := Allocate(subnet, used, named, preferred, s.previous)
	if err != nil {
		return netip.Addr{}, err
	}
	if address != preferred {
		s.previous = address
	}
	if err := connect(host, namespace, id, address, Gateway(subnet)); err != nil {
		return netip.Addr{}, err
	}
	return address, nil
}

// Ensure brings fp0 to subnet's addresses (install step 9).
func (s *Stack) Ensure(subnet netip.Prefix) error {
	host, err := handleIn(s.Host)
	if err != nil {
		return err
	}
	defer host.Close()
	return ensureFP0(host, subnet)
}

// Remove deletes fp0 and every container's veth (install step 9's uninstall, after the containers are gone).
func (s *Stack) Remove() error {
	host, err := handleIn(s.Host)
	if err != nil {
		return err
	}
	defer host.Close()
	return remove(host)
}

// Installed says whether fp0 holds subnet's two addresses and is up.
func (s *Stack) Installed(subnet netip.Prefix) (bool, error) {
	host, err := handleIn(s.Host)
	if err != nil {
		return false, err
	}
	defer host.Close()
	link, err := host.LinkByName(FP0)
	if errors.As(err, &netlink.LinkNotFoundError{}) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	addresses, err := host.AddrList(link, netlink.FAMILY_V4)
	if err != nil {
		return false, err
	}
	found := 0
	for _, address := range addresses {
		ip, _ := netip.AddrFromSlice(address.IP.To4())
		if ones, _ := address.Mask.Size(); ones == 32 && (ip == Gateway(subnet) || ip == ProxySource(subnet)) {
			found++
		}
	}
	return found == 2 && len(addresses) == 2 && link.Attrs().Flags&net.FlagUp != 0, nil
}
