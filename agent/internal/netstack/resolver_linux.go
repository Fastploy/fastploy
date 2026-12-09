package netstack

import (
	"net"
	"syscall"

	"golang.org/x/sys/unix"
)

// freebind binds an address the Server may not hold yet: fp0 gets the gateway when install step 9 or the first
// container brings it up.
func freebind() net.ListenConfig {
	return net.ListenConfig{Control: func(_, _ string, raw syscall.RawConn) error {
		var failure error
		err := raw.Control(func(fd uintptr) {
			failure = unix.SetsockoptInt(int(fd), unix.SOL_IP, unix.IP_FREEBIND, 1)
		})
		if err != nil {
			return err
		}
		return failure
	}}
}
