package runtime

import (
	"bufio"
	"fmt"
	"os"
	"slices"
	"strconv"
	"strings"
)

// tcpListen is the state of a listening socket in /proc/net/tcp.
const tcpListen = "0A"

// ListeningPorts are the TCP ports the process pid's network namespace listens on, from /proc/<pid>/net/tcp and tcp6,
// so a check that fails names the port the container uses, without exec and in a distroless image too.
func ListeningPorts(pid int) []int {
	var ports []int
	for _, file := range []string{"tcp", "tcp6"} {
		ports = append(ports, listeningIn(fmt.Sprintf("/proc/%d/net/%s", pid, file))...)
	}
	slices.Sort(ports)
	return slices.Compact(ports)
}

func listeningIn(path string) []int {
	file, err := os.Open(path)
	if err != nil {
		return nil
	}
	defer file.Close()
	return parseListening(bufio.NewScanner(file))
}

// parseListening reads the table's lines after its header: `sl local_address rem_address st …`, with the local
// address as hexadecimal address:port.
func parseListening(lines *bufio.Scanner) []int {
	var ports []int
	lines.Scan()
	for lines.Scan() {
		fields := strings.Fields(lines.Text())
		if len(fields) < 4 || fields[3] != tcpListen {
			continue
		}
		_, port, ok := strings.Cut(fields[1], ":")
		if !ok {
			continue
		}
		if value, err := strconv.ParseUint(port, 16, 16); err == nil && value > 0 {
			ports = append(ports, int(value))
		}
	}
	return ports
}
