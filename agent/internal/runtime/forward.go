package runtime

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strconv"
	"time"

	"github.com/gorilla/websocket"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

const (
	// forwardDialWait bounds the connection to a forwarded port.
	forwardDialWait = 10 * time.Second
	// forwardBuffer is the most a forward stream reads from the port before it sends a message.
	forwardBuffer = 32 << 10
	// closeWait is how long a forward stream waits for the caller's close frame after sending its own.
	closeWait = time.Second
	// maxCloseReason is the longest reason a close frame carries.
	maxCloseReason = 123
)

// forward serves containers/{id}/forward: a WebSocket whose binary messages carry the bytes of one TCP connection to a
// port on the container's loopback, as the database tunnel needs.
func (s *Streams) forward(response http.ResponseWriter, request *http.Request, replica v1.Replica) {
	if !inEnvironment(response, request, replica) {
		return
	}
	port, err := forwardPort(request.URL.Query().Get("port"))
	if err != nil {
		http.Error(response, err.Error(), http.StatusBadRequest)
		return
	}
	pid, ok := s.runningPID(response, replica.ID)
	if !ok {
		return
	}
	limited(s.forwards, response, func() { s.serveForward(response, request, pid, port) })
}

func forwardPort(value string) (int, error) {
	port, err := strconv.ParseUint(value, 10, 16)
	if err != nil || port == 0 {
		return 0, errors.New("port is a TCP port from 1 to 65535")
	}
	return int(port), nil
}

// serveForward connects to the port inside the container's network namespace once the WebSocket is open, and carries
// bytes both ways until either side ends. A port nothing answers on closes the WebSocket with 1011 and the reason.
func (s *Streams) serveForward(response http.ResponseWriter, request *http.Request, pid, port int) {
	conn, err := upgrader.Upgrade(response, request, nil)
	if err != nil {
		return
	}
	defer conn.Close()
	ctx, cancel := context.WithTimeout(request.Context(), forwardDialWait)
	tcp, err := s.Dial(ctx, pid, net.JoinHostPort("127.0.0.1", strconv.Itoa(port)))
	cancel()
	if err != nil {
		closeWith(conn, websocket.CloseInternalServerErr,
			fmt.Sprintf("Nothing answers on port %d in the container: %s", port, err))
		return
	}
	defer tcp.Close()
	pipe(conn, tcp)
}

// pipe writes each of the caller's binary messages to tcp and sends what tcp reads as binary messages, until either
// side ends; then it ends the other: a normal close frame for the caller, a close for tcp.
func pipe(conn *websocket.Conn, tcp net.Conn) {
	ended := make(chan struct{}, 2)
	go func() {
		callerToTCP(conn, tcp)
		ended <- struct{}{}
	}()
	go func() {
		tcpToCaller(tcp, conn)
		ended <- struct{}{}
	}()
	<-ended
	closeWith(conn, websocket.CloseNormalClosure, "")
	_ = tcp.Close()
	// The caller answers the close frame, which ends its reader; a caller that does not is cut off.
	_ = conn.SetReadDeadline(time.Now().Add(closeWait))
	<-ended
}

// callerToTCP copies each binary message to tcp as it arrives, without holding a whole message; other messages are
// ignored.
func callerToTCP(conn *websocket.Conn, tcp net.Conn) {
	for {
		kind, message, err := conn.NextReader()
		if err != nil {
			return
		}
		if kind != websocket.BinaryMessage {
			continue
		}
		if _, err := io.Copy(tcp, message); err != nil {
			return
		}
	}
}

// tcpToCaller sends each read from tcp as one binary message.
func tcpToCaller(tcp net.Conn, conn *websocket.Conn) {
	buffer := make([]byte, forwardBuffer)
	for {
		n, err := tcp.Read(buffer)
		if n > 0 && conn.WriteMessage(websocket.BinaryMessage, buffer[:n]) != nil {
			return
		}
		if err != nil {
			return
		}
	}
}

// closeWith sends a close frame; WriteControl may run beside the stream's writer.
func closeWith(conn *websocket.Conn, code int, reason string) {
	if len(reason) > maxCloseReason {
		reason = reason[:maxCloseReason]
	}
	_ = conn.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(code, reason),
		time.Now().Add(time.Second))
}
