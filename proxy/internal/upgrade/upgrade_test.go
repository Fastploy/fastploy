package upgrade

import (
	"bufio"
	"fmt"
	"net"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// The test binary plays the new process when started with this variable.
const helperEnv = "FASTPLOY_PROXY_UPGRADE_HELPER"

func TestMain(m *testing.M) {
	if os.Getenv(helperEnv) != "" {
		os.Exit(runHelper())
	}
	os.Exit(m.Run())
}

// runHelper accepts on the inherited listener, answers each connection with its pid and the parent's data, and
// reports ready.
func runHelper() int {
	u, err := New()
	if err != nil {
		return 1
	}
	listener, err := u.Listen("web", "tcp", "127.0.0.1:0")
	if err != nil || !u.HasParent() {
		return 2
	}
	u.CloseUnused()
	if os.Getenv(helperEnv) == "fail" {
		return 3
	}
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			fmt.Fprintf(conn, "child %d %s\n", os.Getpid(), u.Data())
			conn.Close()
		}
	}()
	if err := u.Ready(); err != nil {
		return 4
	}
	time.Sleep(5 * time.Second)
	return 0
}

func TestUpgradeHandsTheListenerToTheNewProcess(t *testing.T) {
	u, err := New()
	require.NoError(t, err)
	assert.False(t, u.HasParent())

	listener, err := u.Listen("web", "tcp", "127.0.0.1:0")
	require.NoError(t, err)
	address := u.Addr("web")
	assert.Equal(t, listener.Addr().String(), address)

	t.Setenv(helperEnv, "1")
	process, err := u.Upgrade(os.Args[0], []string{"-test.run=^$"}, []byte("ticket-keys"), 10*time.Second)
	require.NoError(t, err)
	t.Cleanup(func() { _ = process.Kill() })

	// Once this process stops accepting, the new one answers on the same address.
	listener.Close()
	conn, err := net.Dial("tcp", address)
	require.NoError(t, err)
	defer conn.Close()
	line, err := bufio.NewReader(conn).ReadString('\n')
	require.NoError(t, err)
	assert.Equal(t, fmt.Sprintf("child %d ticket-keys", process.Pid), strings.TrimSpace(line))
}

func TestUpgradeFailureKeepsTheOldProcessServing(t *testing.T) {
	u, err := New()
	require.NoError(t, err)
	listener, err := u.Listen("web", "tcp", "127.0.0.1:0")
	require.NoError(t, err)
	defer listener.Close()

	t.Setenv(helperEnv, "fail")
	_, err = u.Upgrade(os.Args[0], []string{"-test.run=^$"}, nil, 10*time.Second)
	assert.ErrorContains(t, err, "exited before it was ready")

	// Nothing changed here: the next upgrade may start.
	go func() {
		conn, err := listener.Accept()
		if err == nil {
			conn.Close()
		}
	}()
	conn, err := net.Dial("tcp", listener.Addr().String())
	require.NoError(t, err)
	conn.Close()
}

func TestUnixSocketsOutliveTheirListener(t *testing.T) {
	u, err := New()
	require.NoError(t, err)
	path := t.TempDir() + "/c.sock"
	if len(path) > 100 {
		dir, err := os.MkdirTemp("", "fp")
		require.NoError(t, err)
		t.Cleanup(func() { os.RemoveAll(dir) })
		path = dir + "/c.sock"
	}

	listener, err := u.Listen("control", "unix", path)
	require.NoError(t, err)
	listener.Close()
	_, err = os.Stat(path)
	assert.NoError(t, err, "the next process accepts on the same socket file")

	// A stale socket file does not stop a fresh start.
	listener, err = u.Listen("control", "unix", path)
	require.NoError(t, err)
	listener.Close()
	u.Forget("control")
	assert.Empty(t, u.Addr("control"))
}

func TestNotifyWritesToSystemd(t *testing.T) {
	dir, err := os.MkdirTemp("", "fp")
	require.NoError(t, err)
	t.Cleanup(func() { os.RemoveAll(dir) })
	socket := dir + "/notify"
	conn, err := net.ListenUnixgram("unixgram", &net.UnixAddr{Name: socket, Net: "unixgram"})
	require.NoError(t, err)
	defer conn.Close()

	t.Setenv("NOTIFY_SOCKET", socket)
	require.NoError(t, NotifyReady(true))

	buffer := make([]byte, 256)
	n, err := conn.Read(buffer)
	require.NoError(t, err)
	assert.Equal(t, fmt.Sprintf("READY=1\nMAINPID=%d", os.Getpid()), string(buffer[:n]))

	t.Setenv("NOTIFY_SOCKET", "")
	assert.NoError(t, Notify("READY=1"))
}
