package remotedialer

import (
	"io"
	"time"

	"github.com/gorilla/websocket"
)

type wsWrapper struct {
	// conn is the underlying websocket connection
	conn *websocket.Conn
	// sender is its one writer (Fastploy's change)
	sender *sender
}

func newWSConn(conn *websocket.Conn) *wsWrapper {
	w := &wsWrapper{
		conn:   conn,
		sender: newSender(conn),
	}
	w.setupDeadline()
	return w
}

type wsConn interface {
	// Close will indicate the underlying websocket connection
	Close() error
	// NextReader gets a new reader from the underlying websocket connection
	NextReader() (int, io.Reader, error)
	// WriteControl writes a new websocket control frame, see https://datatracker.ietf.org/doc/html/rfc6455#section-5.5
	WriteControl(messageType int, deadline time.Time, data []byte) error
	// WriteMessage writes a message about the session or a connection ahead of every connection's data
	WriteMessage(messageType int, deadline time.Time, data []byte) error
	// WriteData writes a message with a connection's data once its turn came
	WriteData(from *connection, deadline time.Time, data []byte) error
	// Send starts writing what the other methods take, until the function it returns is called
	Send() (stop func())
}

func (w *wsWrapper) WriteControl(messageType int, _ time.Time, data []byte) error {
	return w.sender.sendControl(messageType, data)
}

func (w *wsWrapper) WriteMessage(messageType int, _ time.Time, data []byte) error {
	return w.sender.sendControl(messageType, data)
}

func (w *wsWrapper) WriteData(from *connection, deadline time.Time, data []byte) error {
	return w.sender.sendData(from, deadline, data)
}

// Send runs the session's sender (Fastploy's change) until the function it returns stops it.
func (w *wsWrapper) Send() (stop func()) {
	go w.sender.run()
	return func() { w.sender.fail(errSessionClosed) }
}

func (w *wsWrapper) NextReader() (int, io.Reader, error) {
	return w.conn.NextReader()
}

func (w *wsWrapper) Close() error {
	return w.conn.Close()
}

func (w *wsWrapper) setupDeadline() {
	w.conn.SetReadDeadline(time.Now().Add(PingWaitDuration))
	w.conn.SetPingHandler(func(string) error {
		if err := w.sender.sendControl(websocket.PongMessage, []byte("")); err != nil {
			return err
		}
		return w.conn.SetReadDeadline(time.Now().Add(PingWaitDuration))
	})
	w.conn.SetPongHandler(func(string) error {
		w.sender.answered()
		return w.conn.SetReadDeadline(time.Now().Add(PingWaitDuration))
	})
}
