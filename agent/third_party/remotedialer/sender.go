package remotedialer

import (
	"errors"
	"os"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

const (
	// maxFrame is the most data one message carries, so a small one never waits long behind another stream's.
	maxFrame = 16 << 10
	// queueTime is how long what is under way may take to drain, beyond the link's own round trip. Whatever is sent
	// next, a pong or a key, waits that long behind it.
	queueTime = 500 * time.Millisecond
	// minWindow keeps data moving on any link, and is where a session starts; the slowest that still drains it within
	// the gateway's 20 seconds of silence carries 3 KB a second.
	minWindow = 64 << 10
	// maxWindow bounds what is under way when a link turns slow at once. With MaxBuffer it stays below MaxUnread, so
	// a connection whose peer pauses when asked is never cut off.
	maxWindow = 4 << 20
	// markEvery is how many bytes follow one ping at most before the next.
	markEvery = 64 << 10
	// idleAfter is how long without data makes what the window learned about the link stale.
	idleAfter = time.Second
	// maxControl bounds the control messages that wait for a link that takes none.
	maxControl = 64 << 10
)

var (
	errSessionClosed  = errors.New("remotedialer: the session is closed")
	errControlBacklog = errors.New("remotedialer: the peer takes no control messages")
)

// sender is the one writer of a session's WebSocket. Control messages (pings, pongs, dials, pauses, closes) go before
// any data, and the streams' data goes one frame at a time in the order the streams asked.
//
// Nothing overtakes what the network between the two ends already holds, which can be many megabytes, so the sender
// also bounds the data under way: no more than the link drains in queueTime. A WebSocket's peer answers every ping,
// in order, once it read everything before it, so a ping after the data says when that data arrived.
type sender struct {
	conn *websocket.Conn

	mu      sync.Mutex
	changed sync.Cond
	err     error
	control []controlMessage
	// waiting are the streams' frames, each of a blocked Write: a stream holds one at a time.
	waiting []*dataFrame
	window  window
}

type controlMessage struct {
	kind int
	data []byte
}

type dataFrame struct {
	from *connection
	data []byte
	done chan error
}

func newSender(conn *websocket.Conn) *sender {
	s := &sender{conn: conn, window: window{size: minWindow}}
	s.changed.L = &s.mu
	return s
}

// sendControl queues a message that goes before all data. It never blocks, since the session's reader calls it: a
// reader that waited for a link to take its pong would read nothing meanwhile.
func (s *sender) sendControl(kind int, data []byte) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.err != nil {
		return s.err
	}
	if len(s.control) >= maxControl {
		s.failLocked(errControlBacklog)
		return s.err
	}
	s.control = append(s.control, controlMessage{kind, data})
	s.changed.Signal()
	return nil
}

// sendData writes one frame of a stream once its turn came and the window has room, or fails at deadline.
func (s *sender) sendData(from *connection, deadline time.Time, data []byte) error {
	frame := &dataFrame{from: from, data: data, done: make(chan error, 1)}
	s.mu.Lock()
	if s.err != nil {
		s.mu.Unlock()
		return s.err
	}
	s.waiting = append(s.waiting, frame)
	s.changed.Signal()
	s.mu.Unlock()
	if deadline.IsZero() {
		return <-frame.done
	}
	timer := time.NewTimer(time.Until(deadline))
	defer timer.Stop()
	select {
	case err := <-frame.done:
		return err
	case <-timer.C:
	}
	if s.withdraw(frame) {
		return os.ErrDeadlineExceeded
	}
	return <-frame.done
}

// withdraw takes a frame back, unless it is being written.
func (s *sender) withdraw(frame *dataFrame) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	for i, waiting := range s.waiting {
		if waiting == frame {
			s.waiting = append(s.waiting[:i], s.waiting[i+1:]...)
			return true
		}
	}
	return false
}

// run writes until the session ends or a write fails.
func (s *sender) run() {
	for {
		control, frame := s.next()
		switch {
		case control != nil:
			if err := s.write(control.kind, control.data); err != nil {
				s.fail(err)
			}
		case frame == nil:
			return
		default:
			frame.done <- s.writeFrame(frame)
		}
	}
}

// next waits for the message to write now; it is neither kind once the sender failed.
func (s *sender) next() (*controlMessage, *dataFrame) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for s.err == nil {
		switch {
		case len(s.control) > 0:
			control := s.control[0]
			s.control = s.control[1:]
			if control.kind == websocket.PingMessage {
				s.window.marked(time.Now())
			}
			return &control, nil
		case s.window.wantsMark():
			s.window.marked(time.Now())
			return &controlMessage{kind: websocket.PingMessage}, nil
		case len(s.waiting) > 0 && s.window.open():
			frame := s.waiting[0]
			s.waiting = s.waiting[1:]
			return nil, frame
		}
		s.changed.Wait()
	}
	return nil, nil
}

func (s *sender) writeFrame(frame *dataFrame) error {
	// A stream that closed while its frame waited has nobody left to read it.
	if err := frame.from.Err(); err != nil {
		return err
	}
	s.mu.Lock()
	s.window.sending(len(frame.data), time.Now())
	s.mu.Unlock()
	err := s.write(websocket.BinaryMessage, frame.data)
	if err != nil {
		s.fail(err)
	}
	return err
}

func (s *sender) write(kind int, data []byte) error {
	deadline := time.Now().Add(PingWaitDuration)
	if kind != websocket.BinaryMessage {
		return s.conn.WriteControl(kind, data, deadline)
	}
	if err := s.conn.SetWriteDeadline(deadline); err != nil {
		return err
	}
	return s.conn.WriteMessage(kind, data)
}

// answered takes a pong, which answers the oldest ping not answered yet.
func (s *sender) answered() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.window.answered(time.Now())
	s.changed.Signal()
}

func (s *sender) fail(err error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.failLocked(err)
}

// failLocked ends the sender and the WebSocket under it, whose reader then ends the session.
func (s *sender) failLocked(err error) {
	if s.err != nil {
		return
	}
	s.err = err
	for _, frame := range s.waiting {
		frame.done <- err
	}
	s.waiting, s.control = nil, nil
	s.changed.Broadcast()
	_ = s.conn.Close()
}

// window is how many bytes may be under way to the peer, learned from how long the peer takes to answer a ping sent
// behind them. A ping answered within queueTime of the fastest one lets it grow, and a later one shrinks it, each to
// what would have taken the fastest round trip and queueTime.
type window struct {
	size int64
	// sent counts every byte of data, arrived those a pong has answered for, and unmarked those since the last ping.
	sent, arrived, unmarked int64
	lastSent                time.Time
	fastest                 time.Duration
	marks                   []mark
}

// mark is a ping on its way: what had been sent before it, and how much of that was under way.
type mark struct {
	at             time.Time
	sent, underWay int64
}

func (w *window) open() bool { return w.sent-w.arrived < w.size }

func (w *window) wantsMark() bool { return w.unmarked > 0 && w.unmarked >= min(markEvery, w.size/4) }

func (w *window) sending(bytes int, now time.Time) {
	if now.Sub(w.lastSent) > idleAfter {
		w.size = minWindow
	}
	w.lastSent = now
	w.sent += int64(bytes)
	w.unmarked += int64(bytes)
}

func (w *window) marked(now time.Time) {
	w.marks = append(w.marks, mark{at: now, sent: w.sent, underWay: w.sent - w.arrived})
	w.unmarked = 0
}

func (w *window) answered(now time.Time) {
	if len(w.marks) == 0 {
		return
	}
	answered := w.marks[0]
	w.marks = w.marks[1:]
	w.arrived = answered.sent
	took := max(now.Sub(answered.at), time.Microsecond)
	if w.fastest == 0 || took < w.fastest {
		w.fastest = took
	}
	allowed := w.fastest + queueTime
	fits := int64(float64(answered.underWay) * float64(allowed) / float64(took))
	if took > allowed {
		w.size = max(minWindow, min(w.size, fits))
	} else {
		w.size = min(maxWindow, max(w.size, fits))
	}
}

// Ping asks the peer for a pong, ahead of the session's data. A session's pings all go through here or through its own
// interval, never to the WebSocket directly: the sender counts the pongs against the pings it sent.
func (s *Session) Ping() error {
	return s.sendPing()
}
