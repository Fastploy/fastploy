package upgrade

import (
	"net"
	"os"
	"strconv"
	"strings"
)

// Notify sends a state to systemd's notification socket, when the process runs under a Type=notify unit; it does
// nothing otherwise.
func Notify(state string) error {
	socket := os.Getenv("NOTIFY_SOCKET")
	if socket == "" {
		return nil
	}
	if strings.HasPrefix(socket, "@") {
		// An abstract socket.
		socket = "\x00" + socket[1:]
	}
	conn, err := net.DialUnix("unixgram", nil, &net.UnixAddr{Name: socket, Net: "unixgram"})
	if err != nil {
		return err
	}
	defer conn.Close()
	_, err = conn.Write([]byte(state))
	return err
}

// NotifyReady reports this process ready; as the new process of an upgrade it also names itself the unit's main
// process, which needs NotifyAccess=all in the unit.
func NotifyReady(upgraded bool) error {
	state := "READY=1"
	if upgraded {
		state += "\nMAINPID=" + strconv.Itoa(os.Getpid())
	}
	return Notify(state)
}
