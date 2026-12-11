package gateway

import (
	"context"
	"net"
	"slices"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

const messageError = 3

// countingPeer reads a session's messages as the Agent's end, and answers its pings once answer allows it.
type countingPeer struct {
	ws *websocket.Conn

	mu sync.Mutex
	// unanswered counts the pings held back while hold is set.
	hold       bool
	unanswered int
	data       map[int64]int
	kinds      map[int64]int
}

func readAsPeer(t *testing.T, ws *websocket.Conn, hold bool) *countingPeer {
	t.Helper()
	peer := &countingPeer{ws: ws, hold: hold, data: map[int64]int{}, kinds: map[int64]int{}}
	ws.SetPingHandler(func(string) error {
		peer.mu.Lock()
		defer peer.mu.Unlock()
		if peer.hold {
			peer.unanswered++
			return nil
		}
		return peer.pong()
	})
	go func() {
		for {
			_, message, err := ws.ReadMessage()
			if err != nil {
				return
			}
			connID, kind := readHeader(message)
			peer.mu.Lock()
			peer.kinds[kind]++
			if kind == messageData {
				peer.data[connID] += len(message)
			}
			peer.mu.Unlock()
		}
	}()
	return peer
}

func (p *countingPeer) pong() error {
	return p.ws.WriteControl(websocket.PongMessage, nil, time.Now().Add(10*time.Second))
}

// answer sends the pongs held back, and every later one at once.
func (p *countingPeer) answer(t *testing.T) {
	t.Helper()
	p.mu.Lock()
	defer p.mu.Unlock()
	p.hold = false
	for ; p.unanswered > 0; p.unanswered-- {
		if err := p.pong(); err != nil {
			t.Fatal(err)
		}
	}
}

func (p *countingPeer) seen(kind int64) (messages, bytes int) {
	p.mu.Lock()
	defer p.mu.Unlock()
	for _, received := range p.data {
		bytes += received
	}
	return p.kinds[kind], bytes
}

func dialPeer(t *testing.T, session *agentSession) net.Conn {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	conn, err := session.tunnel.Dial(ctx, "tcp", agentAddress)
	if err != nil {
		t.Fatal(err)
	}
	return conn
}

func TestDataWaitsForThePeerToAnswerWhileControlGoesOn(t *testing.T) {
	session, ws := sessionWithPeer(t)
	peer := readAsPeer(t, ws, true)
	stream, closed := dialPeer(t, session), dialPeer(t, session)
	const total = 1 << 20
	written := make(chan error, 2)
	go func() {
		_, err := stream.Write(make([]byte, total))
		written <- err
	}()
	// The first window, and the frame that passed its edge.
	const window = 64<<10 + 17<<10
	eventually(t, 10*time.Second, "the first window arrives", func() bool {
		_, bytes := peer.seen(messageData)
		return bytes >= 64<<10
	})
	go func() {
		_, err := closed.Write([]byte("never read"))
		written <- err
	}()

	// Dials and closes pass the data that waits; a write whose stream closed fails rather than go out late.
	dialPeer(t, session)
	_ = closed.Close()
	eventually(t, 10*time.Second, "the dial and the close arrive", func() bool {
		dials, _ := peer.seen(messageConnect)
		closes, _ := peer.seen(messageError)
		return dials == 3 && closes == 1
	})
	if _, bytes := peer.seen(messageData); bytes > window {
		t.Fatalf("%d bytes went to a peer that answered no ping", bytes)
	}

	peer.answer(t)
	results := []error{<-written, <-written}
	if (results[0] == nil) == (results[1] == nil) {
		t.Fatalf("the open stream's write and the closed one's ended with %v", results)
	}
	eventually(t, 10*time.Second, "the rest arrives", func() bool {
		_, bytes := peer.seen(messageData)
		return bytes >= total
	})
}

// pacedLink takes a millisecond for every write, so streams that send at once wait for it. One that takes all it is
// given leaves no queue, and who sends is then up to the Go scheduler.
type pacedLink struct{ net.Conn }

func (l pacedLink) Write(data []byte) (int, error) {
	<-time.After(time.Millisecond)
	return l.Conn.Write(data)
}

func TestStreamsTakeTurns(t *testing.T) {
	session, ws := sessionOver(t, func(conn net.Conn) net.Conn { return pacedLink{conn} })
	peer := readAsPeer(t, ws, true)
	// Three, since two alternate in any order: one is always being written while the other waits.
	streams := []net.Conn{dialPeer(t, session), dialPeer(t, session), dialPeer(t, session)}
	const total = 2 << 20
	var done atomic.Int32
	var shares []int
	var writers sync.WaitGroup
	for _, conn := range streams {
		writers.Go(func() {
			if _, err := conn.Write(make([]byte, total)); err != nil {
				t.Error(err)
			}
			if done.Add(1) == 1 {
				peer.mu.Lock()
				defer peer.mu.Unlock()
				for _, bytes := range peer.data {
					shares = append(shares, bytes)
				}
			}
		})
	}
	// Every stream waits for its turn before one may go on.
	eventually(t, 10*time.Second, "the first window arrives", func() bool {
		_, bytes := peer.seen(messageData)
		return bytes >= 64<<10
	})
	peer.answer(t)
	writers.Wait()
	if len(shares) != len(streams) || slices.Min(shares) < total/4 {
		t.Fatalf("when one stream was done, the three had %v bytes through", shares)
	}
}

// fullLink is a connection whose peer reads nothing, with every buffer on the way full once full is set. Real buffers
// take the kernel up to a minute to fill with pongs of two bytes.
type fullLink struct {
	net.Conn
	full   atomic.Bool
	closed chan struct{}
	once   sync.Once
}

func (l *fullLink) Write(data []byte) (int, error) {
	if l.full.Load() {
		<-l.closed
		return 0, net.ErrClosed
	}
	return l.Conn.Write(data)
}

func (l *fullLink) Close() error {
	l.once.Do(func() { close(l.closed) })
	return l.Conn.Close()
}

func TestAPeerThatTakesNoPongsEndsTheSession(t *testing.T) {
	link := &fullLink{closed: make(chan struct{})}
	session, ws := sessionOver(t, func(conn net.Conn) net.Conn {
		link.Conn = conn
		return link
	})
	link.full.Store(true)
	// The peer asks on and on.
	failed := make(chan error, 1)
	go func() {
		for {
			if err := ws.WriteControl(websocket.PingMessage, nil, time.Now().Add(time.Minute)); err != nil {
				failed <- err
				return
			}
		}
	}()
	select {
	case <-failed:
	case <-time.After(60 * time.Second):
		t.Fatal("the gateway went on queueing answers")
	}
	if _, err := session.tunnel.Dial(context.Background(), "tcp", agentAddress); err == nil {
		t.Fatal("the session goes on")
	}
}
