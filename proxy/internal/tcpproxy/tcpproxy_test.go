package tcpproxy

import (
	"crypto/tls"
	"io"
	"net"
	"strconv"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/fastploy/fastploy/proxy/internal/certs"
	"github.com/fastploy/fastploy/proxy/internal/config"
	"github.com/fastploy/fastploy/proxy/internal/metrics"
	"github.com/fastploy/fastploy/proxy/internal/testcert"
)

type listeners struct{ forgotten []string }

func (l *listeners) Listen(_, network, address string) (net.Listener, error) {
	return net.Listen(network, address)
}

func (l *listeners) Forget(name string) { l.forgotten = append(l.forgotten, name) }

func TestDialSkipsTargetsThatRefuse(t *testing.T) {
	stopped, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err)
	stoppedAddress := stopped.Addr().String()
	stopped.Close()

	running, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err)
	defer running.Close()

	r := &route{
		config: config.TCPRoute{Targets: []config.Target{{Address: stoppedAddress}, {Address: running.Addr().String()}}},
		dialer: dialer(""),
	}
	for range 3 {
		conn, err := r.dial()
		require.NoError(t, err)
		assert.Equal(t, running.Addr().String(), conn.RemoteAddr().String())
		conn.Close()
	}

	_, err = (&route{dialer: dialer("")}).dial()
	assert.Error(t, err)
}

func TestDrainClosesConnectionsLeftAtTheEnd(t *testing.T) {
	dir := t.TempDir()
	certFile, keyFile := testcert.Write(t, dir, "db", "db.example.com")
	store, err := certs.Load(&config.Document{Certificates: []config.Certificate{{ID: "db", CertFile: certFile, KeyFile: keyFile}}}, true)
	require.NoError(t, err)

	backend, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err)
	defer backend.Close()
	go func() {
		for {
			conn, err := backend.Accept()
			if err != nil {
				return
			}
			go func() { _, _ = io.Copy(conn, conn) }()
		}
	}()

	port := freePort(t)

	l := &listeners{}
	proxy := New(l, "127.0.0.1", func() *certs.Store { return store }, metrics.New())
	require.NoError(t, proxy.Apply([]config.TCPRoute{{ID: "db", AppID: "app", Port: port, Host: "db.example.com", Targets: []config.Target{{Address: backend.Addr().String()}}}}, ""))

	conn, err := tls.Dial("tcp", net.JoinHostPort("127.0.0.1", itoa(port)), &tls.Config{ServerName: "db.example.com", InsecureSkipVerify: true})
	require.NoError(t, err)
	defer conn.Close()
	_, err = conn.Write([]byte("x"))
	require.NoError(t, err)
	_, err = io.ReadFull(conn, make([]byte, 1))
	require.NoError(t, err)

	proxy.Close()
	started := time.Now()
	proxy.Drain(200 * time.Millisecond)
	assert.GreaterOrEqual(t, time.Since(started), 200*time.Millisecond, "an open connection holds the drain to its end")
	_, err = io.ReadFull(conn, make([]byte, 1))
	assert.Error(t, err, "and is closed then")

	require.NoError(t, proxy.Apply(nil, ""))
	assert.Equal(t, []string{"tcp:" + strconv.Itoa(port)}, l.forgotten)
}

func TestApplyKeepsARouteTurnAcrossDocuments(t *testing.T) {
	var addresses []string
	for range 2 {
		backend, err := net.Listen("tcp", "127.0.0.1:0")
		require.NoError(t, err)
		defer backend.Close()
		addresses = append(addresses, backend.Addr().String())
	}
	port := freePort(t)
	proxy := New(&listeners{}, "127.0.0.1", func() *certs.Store { return nil }, metrics.New())
	defer proxy.Close()
	routes := []config.TCPRoute{{ID: "db", AppID: "app", Port: port, Host: "db.example.com",
		Targets: []config.Target{{Address: addresses[0]}, {Address: addresses[1]}}}}

	dialed := map[string]int{}
	for range 4 {
		require.NoError(t, proxy.Apply(routes, ""))
		conn, err := (*proxy.ports[port].routes.Load())["db.example.com"].dial()
		require.NoError(t, err)
		dialed[conn.RemoteAddr().String()]++
		conn.Close()
	}
	assert.Equal(t, map[string]int{addresses[0]: 2, addresses[1]: 2}, dialed)
}

func freePort(t *testing.T) int {
	t.Helper()
	probe, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err)
	defer probe.Close()
	return probe.Addr().(*net.TCPAddr).Port
}

func itoa(n int) string { return strconv.Itoa(n) }
