package netstack

import (
	"fmt"
	"os"
	"runtime"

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

// unprivilegedPortStart is the first port a process that is not root may listen on, in the namespace that opens it.
const unprivilegedPortStart = "/proc/sys/net/ipv4/ip_unprivileged_port_start"

// allowLowPorts lets a process that is not root listen on any port of the namespace, as under Docker: an image that
// runs as a user, such as a Node App, serves port 80. runc refuses this sysctl in the container's spec, so it is
// written from a thread switched into the namespace before the container's process runs; a thread that cannot switch
// back is never reused.
func allowLowPorts(namespace netns.NsHandle) error {
	done := make(chan error, 1)
	go func() {
		runtime.LockOSThread()
		own, err := netns.Get()
		if err != nil {
			done <- err
			return
		}
		defer own.Close()
		if err := netns.Set(namespace); err != nil {
			done <- err
			return
		}
		err = os.WriteFile(unprivilegedPortStart, []byte("0"), 0)
		if netns.Set(own) == nil {
			runtime.UnlockOSThread()
		}
		done <- err
	}()
	return <-done
}
