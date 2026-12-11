package gateway

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/rancher/remotedialer"
)

// remotedialer's message types and header (third_party/remotedialer/message.go): varints of the message ID, the
// connection ID and the type, then for Data and Connect a deadline nobody reads any more.
const (
	messageData    = 1
	messageConnect = 2
	messagePause   = 6
)

func remotedialerData(connID int64, payload []byte) []byte {
	header := make([]byte, 4*binary.MaxVarintLen64)
	offset := binary.PutVarint(header, 1)
	offset += binary.PutVarint(header[offset:], connID)
	offset += binary.PutVarint(header[offset:], messageData)
	offset += binary.PutVarint(header[offset:], 15_000)
	return append(header[:offset], payload...)
}

func readHeader(message []byte) (connID, kind int64) {
	reader := bytes.NewReader(message)
	_, _ = binary.ReadVarint(reader)
	connID, _ = binary.ReadVarint(reader)
	kind, _ = binary.ReadVarint(reader)
	return connID, kind
}

// sessionWithPeer is a gateway session whose Agent end is the test's own WebSocket, which sends whatever the test
// makes it send, pause or not.
func sessionWithPeer(t *testing.T) (*agentSession, *websocket.Conn) {
	t.Helper()
	return sessionOver(t, func(conn net.Conn) net.Conn { return conn })
}

// wrappedListener gives the server wrap's connection for each one it accepts.
type wrappedListener struct {
	net.Listener
	wrap func(net.Conn) net.Conn
}

func (l wrappedListener) Accept() (net.Conn, error) {
	conn, err := l.Listener.Accept()
	if err != nil {
		return nil, err
	}
	return l.wrap(conn), nil
}

// sessionOver is sessionWithPeer with the gateway's connection wrapped.
func sessionOver(t *testing.T, wrap func(net.Conn) net.Conn) (*agentSession, *websocket.Conn) {
	t.Helper()
	gatewaySide := make(chan *websocket.Conn, 1)
	server := httptest.NewUnstartedServer(http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		ws, err := (&websocket.Upgrader{}).Upgrade(response, request, nil)
		if err != nil {
			t.Error(err)
			return
		}
		gatewaySide <- ws
	}))
	server.Listener = wrappedListener{server.Listener, wrap}
	server.Start()
	t.Cleanup(server.Close)
	peer, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(server.URL, "http"), nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = peer.Close() })
	session := newAgentSession("9e8d7c6b-5a49-4382-a716-0f1e2d3c4b5a", "4b7c2a10-8d3e-4f6a-9b21-5c0d7e8f9a12", <-gatewaySide)
	go func() {
		_, _ = session.tunnel.Serve(context.Background())
		session.tunnel.Close()
	}()
	t.Cleanup(session.close)
	return session, peer
}

// An Agent that answers a request through its session must pause when the gateway asks it to; one that keeps sending
// has the connection closed once 16 MiB sit unread, so it cannot grow the gateway's memory without bound.
func TestAnAgentThatIgnoresThePauseIsCutOff(t *testing.T) {
	session, peer := sessionWithPeer(t)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	conn, err := session.tunnel.Dial(ctx, "tcp", agentAddress)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()

	// The peer reads the gateway's dial, then sends 64 MiB to it in 32 KiB messages, as fast as it can, whatever the
	// gateway asks.
	paused := make(chan struct{}, 1)
	sent := make(chan int, 1)
	go func() {
		var connID int64
		for connID == 0 {
			_, message, err := peer.ReadMessage()
			if err != nil {
				sent <- 0
				return
			}
			if id, kind := readHeader(message); kind == messageConnect {
				connID = id
			}
		}
		go func() {
			for {
				_, message, err := peer.ReadMessage()
				if err != nil {
					return
				}
				if _, kind := readHeader(message); kind == messagePause {
					select {
					case paused <- struct{}{}:
					default:
					}
				}
			}
		}()
		chunk := bytes.Repeat([]byte{'x'}, 32<<10)
		total := 0
		for total < 64<<20 {
			if peer.WriteMessage(websocket.BinaryMessage, remotedialerData(connID, chunk)) != nil {
				break
			}
			total += len(chunk)
		}
		sent <- total
	}()

	select {
	case <-paused:
	case <-ctx.Done():
		t.Fatal("the gateway never asked the Agent to pause")
	}
	// The gateway reads nothing until the peer is done, then reads what is left: the connection was closed, with
	// at most the unread limit and one message delivered.
	if total := <-sent; total != 64<<20 {
		t.Fatalf("the peer sent %d bytes", total)
	}
	read, err := io.Copy(io.Discard, conn)
	if !errors.Is(err, remotedialer.ErrUnreadLimit) {
		t.Fatalf("reading the connection ended with %v after %d bytes", err, read)
	}
	if read > remotedialer.MaxUnread+32<<10 {
		t.Fatalf("read %d bytes, more than the unread limit", read)
	}
}

// An Agent that pauses when asked delivers everything, however slowly the gateway reads.
func TestAnAgentThatPausesDeliversEverything(t *testing.T) {
	session, peer := sessionWithPeer(t)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	conn, err := session.tunnel.Dial(ctx, "tcp", agentAddress)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()

	const total = 24 << 20
	go func() {
		var connID int64
		for connID == 0 {
			_, message, err := peer.ReadMessage()
			if err != nil {
				return
			}
			if id, kind := readHeader(message); kind == messageConnect {
				connID = id
			}
		}
		resumed := make(chan bool, 64)
		go func() {
			for {
				_, message, err := peer.ReadMessage()
				if err != nil {
					close(resumed)
					return
				}
				if _, kind := readHeader(message); kind == messagePause || kind == messagePause+1 {
					resumed <- kind != messagePause
				}
			}
		}()
		chunk := bytes.Repeat([]byte{'y'}, 32<<10)
		running := true
		for sent := 0; sent < total; {
			// Honour every pause before the next message, as remotedialer's own writer does.
			for drained := false; !drained; {
				select {
				case state, ok := <-resumed:
					if !ok {
						return
					}
					running = state
				default:
					drained = true
				}
			}
			if !running {
				state, ok := <-resumed
				if !ok {
					return
				}
				running = state
				continue
			}
			if peer.WriteMessage(websocket.BinaryMessage, remotedialerData(connID, chunk)) != nil {
				return
			}
			sent += len(chunk)
		}
	}()

	buffer := make([]byte, 64<<10)
	read := 0
	for read < total {
		n, err := conn.Read(buffer)
		if err != nil {
			t.Fatalf("after %d bytes: %v", read, err)
		}
		read += n
		if read%(4<<20) < n {
			// Read slowly now and then, so the buffer passes the pause mark.
			time.Sleep(50 * time.Millisecond)
		}
	}
}
