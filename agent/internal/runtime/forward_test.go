package runtime

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

// listen serves each connection on loopback with handle, and closes the listener when the test ends.
func listen(t *testing.T, handle func(net.Conn)) net.Listener {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = listener.Close() })
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			go func() {
				defer conn.Close()
				handle(conn)
			}()
		}
	}()
	return listener
}

// dialsTo makes the streams' Dial reach listener, recording each pid and address asked for.
func dialsTo(listener net.Listener, asked chan<- string) func(*Streams) {
	return func(s *Streams) {
		s.Dial = func(ctx context.Context, pid int, address string) (net.Conn, error) {
			select {
			case asked <- fmt.Sprintf("%d %s", pid, address):
			default:
			}
			return (&net.Dialer{}).DialContext(ctx, "tcp", listener.Addr().String())
		}
	}
}

func wsURL(server *httptest.Server, path string) string {
	return "ws" + strings.TrimPrefix(server.URL, "http") + Prefix + path
}

func dialForward(t *testing.T, server *httptest.Server, query string) *websocket.Conn {
	t.Helper()
	conn, response, err := websocket.DefaultDialer.Dial(wsURL(server, "containers/r-a/forward?"+query), nil)
	if err != nil {
		t.Fatalf("%v %+v", err, response)
	}
	t.Cleanup(func() { _ = conn.Close() })
	return conn
}

// pgMessage is a message of PostgreSQL's protocol: its type, its length including itself, and its body.
func pgMessage(kind byte, body string) []byte {
	out := []byte{kind, 0, 0, 0, 0}
	binary.BigEndian.PutUint32(out[1:], uint32(4+len(body)))
	return append(out, body...)
}

// fakePostgres reads a startup message and answers that authentication passed and it is ready, then answers each
// query with a data row naming it, until the client terminates.
func fakePostgres(conn net.Conn) {
	var length uint32
	if binary.Read(conn, binary.BigEndian, &length) != nil || length < 8 {
		return
	}
	if _, err := io.CopyN(io.Discard, conn, int64(length-4)); err != nil {
		return
	}
	_, _ = conn.Write(append(pgMessage('R', "\x00\x00\x00\x00"), pgMessage('Z', "I")...))
	for {
		header := make([]byte, 5)
		if _, err := io.ReadFull(conn, header); err != nil || header[0] == 'X' {
			return
		}
		body := make([]byte, binary.BigEndian.Uint32(header[1:])-4)
		if _, err := io.ReadFull(conn, body); err != nil {
			return
		}
		_, _ = conn.Write(append(pgMessage('D', "row for "+strings.TrimRight(string(body), "\x00")), pgMessage('Z', "I")...))
	}
}

// readUntil reads binary messages until what was read ends with suffix.
func readUntil(t *testing.T, conn *websocket.Conn, suffix []byte) []byte {
	t.Helper()
	var got []byte
	_ = conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	for !bytes.HasSuffix(got, suffix) {
		kind, data, err := conn.ReadMessage()
		if err != nil || kind != websocket.BinaryMessage {
			t.Fatalf("read %q then %v (kind %d)", got, err, kind)
		}
		got = append(got, data...)
	}
	return got
}

func TestForwardCarriesAPostgresSessionAndClosesWhenTheServerEnds(t *testing.T) {
	asked := make(chan string, 1)
	_, r, server := streamsFor(t, dialsTo(listen(t, fakePostgres), asked))
	conn := dialForward(t, server, "environment=prod&port=5432")
	if got, want := <-asked, fmt.Sprintf("%d 127.0.0.1:5432", r.PID("r-a")); got != want {
		t.Fatalf("dialed %q, want %q", got, want)
	}
	startup := []byte{0, 0, 0, 12, 0, 3, 0, 0, 'x', 0, 0, 0}
	if err := conn.WriteMessage(websocket.BinaryMessage, startup); err != nil {
		t.Fatal(err)
	}
	ready := pgMessage('Z', "I")
	if got := readUntil(t, conn, ready); !bytes.Equal(got, append(pgMessage('R', "\x00\x00\x00\x00"), ready...)) {
		t.Fatalf("startup answered %q", got)
	}
	// A message split over two WebSocket messages reaches the server whole.
	query := pgMessage('Q', "select 1\x00")
	_ = conn.WriteMessage(websocket.BinaryMessage, query[:4])
	_ = conn.WriteMessage(websocket.BinaryMessage, query[4:])
	if got := readUntil(t, conn, ready); !bytes.Equal(got, append(pgMessage('D', "row for select 1"), ready...)) {
		t.Fatalf("query answered %q", got)
	}
	_ = conn.WriteMessage(websocket.BinaryMessage, pgMessage('X', ""))
	_, _, err := conn.ReadMessage()
	if !websocket.IsCloseError(err, websocket.CloseNormalClosure) {
		t.Fatalf("after the server ended: %v", err)
	}
}

func TestConcurrentForwardsKeepTheirBytesApartAndInOrder(t *testing.T) {
	ended := make(chan struct{}, 8)
	echo := listen(t, func(conn net.Conn) {
		_, _ = io.Copy(conn, conn)
		ended <- struct{}{}
	})
	_, _, server := streamsFor(t, dialsTo(echo, nil))
	var wait sync.WaitGroup
	for range 8 {
		conn := dialForward(t, server, "environment=prod&port=8080")
		wait.Go(func() { echoes(t, conn) })
	}
	wait.Wait()
	for i := range 8 {
		select {
		case <-ended:
		case <-time.After(5 * time.Second):
			t.Fatalf("only %d of the port's connections ended after the callers closed", i)
		}
	}
}

// echoes sends 256 KiB of random bytes in pieces while reading them back, then closes.
func echoes(t *testing.T, conn *websocket.Conn) {
	sent := make([]byte, 256<<10)
	_, _ = rand.Read(sent)
	go func() {
		for piece := range slices.Chunk(sent, 3000) {
			if conn.WriteMessage(websocket.BinaryMessage, piece) != nil {
				return
			}
		}
	}()
	var got []byte
	_ = conn.SetReadDeadline(time.Now().Add(10 * time.Second))
	for len(got) < len(sent) {
		_, data, err := conn.ReadMessage()
		if err != nil {
			t.Errorf("after %d bytes: %v", len(got), err)
			return
		}
		got = append(got, data...)
	}
	if !bytes.Equal(got, sent) {
		t.Error("the bytes came back changed")
	}
	_ = conn.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(websocket.CloseNormalClosure, ""),
		time.Now().Add(time.Second))
}

func TestForwardRefusesBadRequestsBeforeTheUpgrade(t *testing.T) {
	_, _, server := streamsFor(t)
	base := server.URL + Prefix + "containers/"
	cases := map[string]int{
		"r-a/forward?environment=staging&port=5432": http.StatusForbidden,
		"r-zz/forward?environment=prod&port=5432":   http.StatusNotFound,
		"r-stopped/forward?environment=prod&port=1": http.StatusConflict,
	}
	for _, port := range []string{"", "0", "65536", "x", "-1", "+80", "80.0"} {
		cases["r-a/forward?environment=prod&port="+port] = http.StatusBadRequest
	}
	for path, want := range cases {
		if code, body := get(t, base+path); code != want {
			t.Errorf("%s: %d %s, want %d", path, code, body, want)
		}
	}
}

func TestAForwardToAPortNothingAnswersOnClosesWithTheReason(t *testing.T) {
	_, _, server := streamsFor(t, func(s *Streams) {
		s.Dial = func(context.Context, int, string) (net.Conn, error) {
			return nil, errors.New("connect: connection refused")
		}
	})
	conn := dialForward(t, server, "environment=prod&port=5432")
	_, _, err := conn.ReadMessage()
	var closed *websocket.CloseError
	if !errors.As(err, &closed) || closed.Code != websocket.CloseInternalServerErr ||
		closed.Text != "Nothing answers on port 5432 in the container: connect: connection refused" {
		t.Fatalf("%v", err)
	}
}

func TestForwardsHaveTheirOwnCap(t *testing.T) {
	_, _, server := streamsFor(t, dialsTo(listen(t, func(conn net.Conn) { _, _ = io.Copy(conn, conn) }), nil))
	conns := make([]*websocket.Conn, maxForwardStreams)
	for i := range conns {
		conns[i] = dialForward(t, server, "environment=prod&port=80")
	}
	_, response, err := websocket.DefaultDialer.Dial(wsURL(server, "containers/r-a/forward?environment=prod&port=80"), nil)
	if err == nil || response.StatusCode != http.StatusTooManyRequests || response.Header.Get("Retry-After") != "1" {
		t.Fatalf("past the cap: %v %+v", err, response)
	}
	if code, _ := get(t, server.URL+Prefix+"containers/r-a/logs?environment=prod"); code != http.StatusOK {
		t.Fatalf("logs beside full forwards: %d", code)
	}
	_ = conns[0].Close()
	eventually(t, "a slot frees once a caller goes", func() bool {
		conn, _, err := websocket.DefaultDialer.Dial(wsURL(server, "containers/r-a/forward?environment=prod&port=80"), nil)
		if err == nil {
			_ = conn.Close()
		}
		return err == nil
	})
}
