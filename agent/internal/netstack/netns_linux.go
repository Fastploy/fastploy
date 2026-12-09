package netstack

import (
	"fmt"

	"github.com/vishvananda/netlink"
	"github.com/vishvananda/netns"
)

// handleIn is a netlink handle in the network namespace at path, the Agent's own when path is empty. Every call on it
// runs in that namespace, so no thread switches namespaces.
func handleIn(path string) (*netlink.Handle, error) {
	if path == "" {
		return netlink.NewHandle()
	}
	namespace, err := netns.GetFromPath(path)
	if err != nil {
		return nil, fmt.Errorf("the network namespace %s: %w", path, err)
	}
	defer namespace.Close()
	return netlink.NewHandleAt(namespace)
}
