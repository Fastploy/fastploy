package identity

import (
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
	"time"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	"github.com/gorilla/websocket"
)

const (
	challengePath = "/v1/challenge"
	sessionPath   = "/v1/session"
)

// Challenge asks the gateway for a session challenge (GET /v1/challenge), valid for 60 seconds.
func (c *Client) Challenge(ctx context.Context) (string, error) {
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, c.agentsURL+challengePath, nil)
	if err != nil {
		return "", err
	}
	response, err := c.http.Do(request)
	if err != nil {
		return "", fmt.Errorf("reach %s: %w", challengePath, err)
	}
	defer response.Body.Close()
	answer, err := io.ReadAll(io.LimitReader(response.Body, maxAnswerBytes))
	if err != nil {
		return "", err
	}
	if response.StatusCode != http.StatusOK {
		return "", &RefusedError{Status: response.StatusCode, Reason: errorReason(answer, response.StatusCode)}
	}
	var challenge v1.Challenge
	if err := v1.Decode(answer, &challenge); err != nil {
		return "", fmt.Errorf("the challenge: %w", err)
	}
	return challenge.Challenge, nil
}

// DialSession opens the session's WebSocket (GET /v1/session) with the signed upgrade's headers, under the same
// rules as every other request: https only (or http to loopback), IPv4, no proxy from the environment. A refused
// upgrade returns the response, whose body the caller reads and closes.
func (c *Client) DialSession(ctx context.Context, header http.Header) (*websocket.Conn, *http.Response, error) {
	sessionURL := "wss" + strings.TrimPrefix(c.agentsURL, "https") + sessionPath
	if strings.HasPrefix(c.agentsURL, "http://") {
		sessionURL = "ws" + strings.TrimPrefix(c.agentsURL, "http") + sessionPath
	}
	dialer := &net.Dialer{Timeout: 10 * time.Second, KeepAlive: 30 * time.Second}
	websocketDialer := &websocket.Dialer{
		NetDialContext: func(ctx context.Context, _, address string) (net.Conn, error) {
			return dialer.DialContext(ctx, "tcp4", address)
		},
		HandshakeTimeout: 10 * time.Second,
	}
	return websocketDialer.DialContext(ctx, sessionURL, header)
}

// errorReason is the reason an error.json answer gives, or the status's own text.
func errorReason(answer []byte, status int) string {
	var refusal v1.ErrorAnswer
	if v1.Decode(answer, &refusal) != nil {
		return http.StatusText(status)
	}
	return refusal.Error
}
