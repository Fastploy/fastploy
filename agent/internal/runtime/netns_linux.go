package runtime

import (
	"context"
	"fmt"
	"net"
	goruntime "runtime"

	"golang.org/x/sys/unix"
)

// DialInNetns opens a TCP connection to address inside the network namespace of the process pid, so a check reaches a
// container that has no address the host can route to, and one that listens on its loopback only. The socket is made
// on a thread switched into that namespace and back; a thread that cannot switch back is never reused.
func DialInNetns(ctx context.Context, pid int, address string) (net.Conn, error) {
	type dialed struct {
		conn net.Conn
		err  error
	}
	result := make(chan dialed, 1)
	go func() {
		goruntime.LockOSThread()
		conn, restored, err := dialFromThread(ctx, pid, address)
		if restored {
			goruntime.UnlockOSThread()
		}
		result <- dialed{conn, err}
	}()
	out := <-result
	return out.conn, out.err
}

// dialFromThread dials from the locked thread inside pid's network namespace and says whether the thread is back in
// its own.
func dialFromThread(ctx context.Context, pid int, address string) (net.Conn, bool, error) {
	own, err := unix.Open("/proc/thread-self/ns/net", unix.O_RDONLY|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, true, err
	}
	defer unix.Close(own)
	target, err := unix.Open(fmt.Sprintf("/proc/%d/ns/net", pid), unix.O_RDONLY|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, true, fmt.Errorf("the container's network: %w", err)
	}
	defer unix.Close(target)
	if err := unix.Setns(target, unix.CLONE_NEWNET); err != nil {
		return nil, true, fmt.Errorf("the container's network: %w", err)
	}
	conn, err := (&net.Dialer{}).DialContext(ctx, "tcp", address)
	return conn, unix.Setns(own, unix.CLONE_NEWNET) == nil, err
}
