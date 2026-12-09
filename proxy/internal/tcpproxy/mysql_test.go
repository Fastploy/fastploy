package tcpproxy

import (
	"bytes"
	"encoding/binary"
	"io"
	"net"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/fastploy/fastploy/proxy/internal/certs"
	"github.com/fastploy/fastploy/proxy/internal/config"
	"github.com/fastploy/fastploy/proxy/internal/metrics"
)

func mysqlPacket(sequence byte, payload []byte) []byte {
	return append([]byte{byte(len(payload)), byte(len(payload) >> 8), byte(len(payload) >> 16), sequence}, payload...)
}

func clientPacket(capabilities uint32, size int) []byte {
	payload := make([]byte, size)
	binary.LittleEndian.PutUint32(payload, capabilities)
	return mysqlPacket(1, payload)
}

var greeting = mysqlPacket(0, []byte("\x0aserver greeting"))

// mysqlServer plays a server: it sends the greeting, reports what it received, if anything, then echoes.
func mysqlServer(t *testing.T) (string, <-chan []byte) {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err)
	t.Cleanup(func() { listener.Close() })
	received := make(chan []byte, 8)
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			go func() {
				defer conn.Close()
				_, _ = conn.Write(greeting)
				data := make([]byte, 64)
				n, err := io.ReadAtLeast(conn, data, 1)
				if err != nil {
					return
				}
				received <- data[:n]
				_, _ = conn.Write([]byte("server bytes"))
				_, _ = io.Copy(conn, conn)
			}()
		}
	}()
	return listener.Addr().String(), received
}

// gateProxy serves one MySQL route on a free port and answers its address.
func gateProxy(t *testing.T, target string, allowed ...string) (*Proxy, string, config.TCPRoute) {
	t.Helper()
	port := freePort(t)
	proxy := New(&listeners{}, "127.0.0.1", func() *certs.Store { return nil }, metrics.New())
	t.Cleanup(proxy.Close)
	route := config.TCPRoute{ID: "my", AppID: "app", Protocol: config.ProtocolMySQL, Port: port, Host: "shop.example.com",
		Targets: []config.Target{{Address: target}}, AllowedAddresses: allowed}
	require.NoError(t, proxy.Apply([]config.TCPRoute{route}, ""))
	return proxy, net.JoinHostPort("127.0.0.1", itoa(port)), route
}

func dialGate(t *testing.T, address string) net.Conn {
	t.Helper()
	conn, err := net.Dial("tcp", address)
	require.NoError(t, err)
	t.Cleanup(func() { conn.Close() })
	require.NoError(t, conn.SetDeadline(time.Now().Add(5*time.Second)))
	return conn
}

func TestGatePassesATLSRequestThroughUntouched(t *testing.T) {
	target, received := mysqlServer(t)
	_, address, _ := gateProxy(t, target)
	conn := dialGate(t, address)

	got, err := readPacket(conn)
	require.NoError(t, err)
	assert.Equal(t, greeting, got)
	request := clientPacket(clientProtocol41|clientSSL, 32)
	_, err = conn.Write(append(request, "client hello"...))
	require.NoError(t, err)
	data := <-received
	assert.True(t, bytes.HasPrefix(append(request, "client hello"...), data) && len(data) >= len(request), "server received %q", data)
	reply := make([]byte, len("server bytes"))
	_, err = io.ReadFull(conn, reply)
	require.NoError(t, err)
	assert.Equal(t, "server bytes", string(reply))
}

func TestGateTurnsAwayAPlainLoginWithError3159(t *testing.T) {
	target, received := mysqlServer(t)
	_, address, _ := gateProxy(t, target)
	conn := dialGate(t, address)

	_, err := readPacket(conn)
	require.NoError(t, err)
	_, err = conn.Write(clientPacket(clientProtocol41, 64))
	require.NoError(t, err)
	reply, err := readPacket(conn)
	require.NoError(t, err)
	assert.Equal(t, byte(2), reply[3])
	assert.Equal(t, byte(0xff), reply[4])
	assert.Equal(t, uint16(secureTransportRequired), binary.LittleEndian.Uint16(reply[5:7]))
	assert.True(t, strings.HasSuffix(string(reply), "#HY000"+PlainRefused), "reply %q", reply)
	// The connection ends, and the login with its password proof never reached the server.
	_, err = conn.Read(make([]byte, 1))
	assert.Error(t, err)
	assert.Empty(t, received)
}

func TestGateLeavesOutTheSQLStateForOldClients(t *testing.T) {
	got := errorPacket(2, false)
	assert.NotContains(t, string(got), "#HY000")
	assert.True(t, bytes.HasSuffix(got, []byte(PlainRefused)))
}

func TestGateRefusesAnAddressItDoesNotAllowBeforeTheGreeting(t *testing.T) {
	target, _ := mysqlServer(t)
	_, address, _ := gateProxy(t, target, "203.0.113.0/24")
	conn := dialGate(t, address)
	_, err := conn.Read(make([]byte, 1))
	assert.ErrorIs(t, err, io.EOF, "nothing, not even the greeting, reaches a refused address")
}

func TestGateRefusesAnOversizedFirstPacket(t *testing.T) {
	target, received := mysqlServer(t)
	_, address, _ := gateProxy(t, target)
	conn := dialGate(t, address)
	_, err := readPacket(conn)
	require.NoError(t, err)
	_, err = conn.Write([]byte{0xff, 0xff, 0xff, 1})
	require.NoError(t, err)
	_, err = conn.Read(make([]byte, 1))
	assert.Error(t, err)
	assert.Empty(t, received)
}

func TestApplyEndsTheConnectionsARouteNoLongerAdmits(t *testing.T) {
	target, received := mysqlServer(t)
	proxy, address, route := gateProxy(t, target)
	open := func() net.Conn {
		conn := dialGate(t, address)
		_, err := readPacket(conn)
		require.NoError(t, err)
		_, err = conn.Write(clientPacket(clientProtocol41|clientSSL, 32))
		require.NoError(t, err)
		<-received
		_, err = io.ReadFull(conn, make([]byte, len("server bytes")))
		require.NoError(t, err)
		return conn
	}
	echoes := func(conn net.Conn) bool {
		if _, err := conn.Write([]byte("x")); err != nil {
			return false
		}
		_, err := io.ReadFull(conn, make([]byte, 1))
		return err == nil
	}

	// The same route again keeps its connections.
	kept := open()
	require.NoError(t, proxy.Apply([]config.TCPRoute{route}, ""))
	assert.True(t, echoes(kept))

	// Allowed addresses that leave the client out end its connection at once.
	narrowed := route
	narrowed.AllowedAddresses = []string{"203.0.113.0/24"}
	require.NoError(t, proxy.Apply([]config.TCPRoute{narrowed}, ""))
	assert.False(t, echoes(kept))

	// So does turning public access off.
	require.NoError(t, proxy.Apply([]config.TCPRoute{route}, ""))
	again := open()
	require.NoError(t, proxy.Apply(nil, ""))
	assert.False(t, echoes(again))
	assert.Empty(t, proxy.Ports())
}
