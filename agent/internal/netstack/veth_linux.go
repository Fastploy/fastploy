package netstack

import (
	"errors"
	"fmt"
	"net/netip"

	"github.com/vishvananda/netlink"
	"github.com/vishvananda/netns"
)

// connect makes the veth pair, its container end created inside the namespace, gives each end its MTU, MAC (MACs),
// address and routes, and brings them up. On failure the pair is deleted.
func connect(host *netlink.Handle, namespace, id string, address, gateway netip.Addr) (err error) {
	name := HostName(id)
	hostMAC, containerMAC := MACs(id)
	target, err := netns.GetFromPath(namespace)
	if err != nil {
		return fmt.Errorf("the container's network namespace: %w", err)
	}
	defer target.Close()
	container, err := netlink.NewHandleAt(target)
	if err != nil {
		return err
	}
	defer container.Close()
	veth := &netlink.Veth{LinkAttrs: netlink.LinkAttrs{Name: name, MTU: MTU, HardwareAddr: hostMAC},
		PeerName: containerInterface, PeerMTU: MTU, PeerHardwareAddr: containerMAC, PeerNamespace: netlink.NsFd(target)}
	if err := host.LinkAdd(veth); err != nil {
		return fmt.Errorf("the veth %s: %w", name, err)
	}
	hostEnd, err := host.LinkByName(name)
	if err != nil {
		return err
	}
	defer func() {
		if err != nil {
			err = errors.Join(err, host.LinkDel(hostEnd))
		}
	}()
	containerEnd, err := container.LinkByName(containerInterface)
	if err != nil {
		return err
	}
	if loopback, err := container.LinkByName("lo"); err != nil || container.LinkSetUp(loopback) != nil {
		return fmt.Errorf("the container's loopback: %w", err)
	}
	if err := allowLowPorts(target); err != nil {
		return fmt.Errorf("the container's ports: %w", err)
	}
	if err := host.LinkSetUp(hostEnd); err != nil {
		return err
	}
	if err := routeContainer(container, containerEnd, address, gateway, hostMAC); err != nil {
		return err
	}
	return routeHost(host, hostEnd, address, gateway, containerMAC)
}

// deleteLink deletes the link named name if there is one: a container's previous run whose namespace the kernel has
// not cleaned up yet.
func deleteLink(host *netlink.Handle, name string) error {
	link, err := host.LinkByName(name)
	if errors.As(err, &netlink.LinkNotFoundError{}) {
		return nil
	}
	if err != nil {
		return err
	}
	return host.LinkDel(link)
}
