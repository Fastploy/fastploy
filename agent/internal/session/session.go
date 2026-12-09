// Package session holds a Server's protocol 1 session with the control plane: a challenge from the gateway, the hello
// signed with the Server's identity key, a WebSocket that remotedialer carries, and a new session after any drop, with
// a jittered backoff from 1–2 to 30 seconds. Through the session the gateway dials agent:80, which this package serves
// with the Agent's handler.
package session

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"sync"
	"time"

	"github.com/fastploy/fastploy/agent/internal/identity"
	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	"github.com/gorilla/websocket"
	"github.com/rancher/remotedialer"
)

const (
	// agentAddress is the one address the gateway may dial through the session.
	agentAddress  = "agent:80"
	welcomeHeader = "X-Fastploy-Welcome"
	// refusalRetry is how long the Agent waits after the control plane refused it a session (revoked, fenced or
	// protocol): such a refusal is a decision, not an outage, so it asks again only this often.
	refusalRetry = 10 * time.Minute
	// stableAfter is how long a session must have lasted for the next one to start from the shortest delay again,
	// so two machines holding one identity, which close each other's sessions, never reconnect every second.
	stableAfter = 30 * time.Second
	maxAnswer   = 64 << 10
)

var b64 = base64.RawURLEncoding

// Config is what a session needs.
type Config struct {
	Client   *identity.Client
	Identity *identity.Identity
	ServerID string
	// Hello is the encoded hello (v1.Encode of a v1.Hello) for the next session; it is asked for each time, so the
	// facts are fresh.
	Hello func() ([]byte, error)
	// Handler serves agent:80, which the gateway dials through the session for the API and the worker.
	Handler http.Handler
	// OnWelcome hears each session's welcome, OnRefusal each refusal, and OnClosed the end of each attempt, a session
	// that held or one that never opened; any may be nil.
	OnWelcome func(v1.Welcome)
	OnRefusal func(v1.Refusal)
	OnClosed  func()
	// Stale, asked every StaleEvery while a session holds, ends it when true, so the next one says what changed since
	// its hello, such as a capability an install step just added; nil never ends one.
	Stale      func() bool
	StaleEvery time.Duration
}

// RefusedError is the control plane's refusal of a session: the Server is revoked or fenced, or speaks a protocol
// it no longer serves.
type RefusedError struct{ Refusal v1.Refusal }

func (e *RefusedError) Error() string { return "the session was refused: " + e.Refusal.Refused }

// Run holds the session until ctx ends: it opens one, carries it until it drops, then opens the next after the
// backoff's delay, or after ten minutes when the control plane refused it.
func Run(ctx context.Context, config Config) error {
	listener := newPipeListener()
	server := &http.Server{Handler: config.Handler, ReadHeaderTimeout: 30 * time.Second}
	go func() { _ = server.Serve(listener) }()
	defer server.Close()

	backoff := NewBackoff(nil)
	for {
		lasted, err := connect(ctx, config, listener)
		if config.OnClosed != nil {
			config.OnClosed()
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		delay := nextDelay(backoff, lasted, err, config.OnRefusal)
		slog.Warn("Agent session closed", "error", err, "lasted", lasted, "retryIn", delay)
		if !sleep(ctx, delay) {
			return ctx.Err()
		}
	}
}

// nextDelay is how long to wait before the next session after one that lasted this long and ended with err.
func nextDelay(backoff *Backoff, lasted time.Duration, err error, onRefusal func(v1.Refusal)) time.Duration {
	var refused *RefusedError
	if errors.As(err, &refused) {
		if onRefusal != nil {
			onRefusal(refused.Refusal)
		}
		backoff.Reset()
		return refusalRetry
	}
	// Asked to slow down (429, by the gateway's or the API's limit): the longest delay, jittered, without raising the
	// backoff.
	var limited *identity.RefusedError
	if errors.As(err, &limited) && limited.Status == http.StatusTooManyRequests {
		return backoff.Limited()
	}
	if lasted >= stableAfter {
		backoff.Reset()
	}
	return backoff.Next()
}

// connect opens one session and carries it until it ends, and says how long it lasted.
func connect(ctx context.Context, config Config, listener *pipeListener) (time.Duration, error) {
	challenge, err := config.Client.Challenge(ctx)
	if err != nil {
		return 0, err
	}
	hello, err := config.Hello()
	if err != nil {
		return 0, fmt.Errorf("the hello: %w", err)
	}
	header := http.Header{
		"X-Fastploy-Server":    {config.ServerID},
		"X-Fastploy-Challenge": {challenge},
		"X-Fastploy-Hello":     {b64.EncodeToString(hello)},
		"X-Fastploy-Signature": {config.Identity.SessionSignature(challenge, config.ServerID, hello)},
	}
	ws, response, err := config.Client.DialSession(ctx, header)
	if err != nil {
		return 0, refusal(response, err)
	}
	welcome, err := readWelcome(response.Header.Get(welcomeHeader))
	if err != nil {
		_ = ws.Close()
		return 0, err
	}
	if config.OnWelcome != nil {
		config.OnWelcome(welcome)
	}
	slog.Info("Agent session opened", "sessionId", welcome.SessionID)
	return carry(ctx, ws, listener, config)
}

// carry serves the gateway's dials to agent:80 until the WebSocket drops or ctx ends.
func carry(ctx context.Context, ws *websocket.Conn, listener *pipeListener, config Config) (time.Duration, error) {
	opened := time.Now()
	allow := func(proto, address string) bool { return proto == "tcp" && address == agentAddress }
	tunnel := remotedialer.NewClientSessionWithDialer(allow, ws, listener.dial)
	stop := context.AfterFunc(ctx, func() { _ = ws.Close() })
	held, release := context.WithCancel(ctx)
	defer release()
	if config.Stale != nil && config.StaleEvery > 0 {
		go closeWhenStale(held, ws, config)
	}
	_, err := tunnel.Serve(ctx)
	stop()
	tunnel.Close()
	_ = ws.Close()
	return time.Since(opened), err
}

// closeWhenStale closes the session's WebSocket once config.Stale says its hello no longer holds.
func closeWhenStale(ctx context.Context, ws *websocket.Conn, config Config) {
	ticker := time.NewTicker(config.StaleEvery)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			if config.Stale() {
				slog.Info("The session's hello changed; opening a new session")
				_ = ws.Close()
				return
			}
		}
	}
}

func readWelcome(header string) (v1.Welcome, error) {
	var welcome v1.Welcome
	raw, err := b64.Strict().DecodeString(header)
	if err == nil {
		err = v1.Decode(raw, &welcome)
	}
	if err != nil {
		return v1.Welcome{}, fmt.Errorf("the welcome: %w", err)
	}
	return welcome, nil
}

// refusal reads why an upgrade was refused: a refusal.json under 403, the gateway's error.json otherwise.
func refusal(response *http.Response, err error) error {
	if response == nil {
		return err
	}
	defer response.Body.Close()
	answer, _ := io.ReadAll(io.LimitReader(response.Body, maxAnswer))
	if response.StatusCode == http.StatusForbidden {
		var refused v1.Refusal
		if v1.Decode(answer, &refused) == nil {
			return &RefusedError{Refusal: refused}
		}
	}
	var failed v1.ErrorAnswer
	if v1.Decode(answer, &failed) != nil {
		failed.Error = http.StatusText(response.StatusCode)
	}
	return &identity.RefusedError{Status: response.StatusCode, Reason: failed.Error}
}

func sleep(ctx context.Context, delay time.Duration) bool {
	timer := time.NewTimer(delay)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-timer.C:
		return true
	}
}

// pipeListener hands the Agent's handler each connection the gateway dials to agent:80, in memory.
type pipeListener struct {
	conns chan net.Conn
	done  chan struct{}
	once  sync.Once
}

func newPipeListener() *pipeListener {
	return &pipeListener{conns: make(chan net.Conn), done: make(chan struct{})}
}

func (l *pipeListener) dial(ctx context.Context, _, address string) (net.Conn, error) {
	if address != agentAddress {
		return nil, fmt.Errorf("the gateway may dial only %s", agentAddress)
	}
	client, server := net.Pipe()
	select {
	case l.conns <- server:
		return client, nil
	case <-ctx.Done():
	case <-l.done:
	}
	_ = client.Close()
	_ = server.Close()
	return nil, net.ErrClosed
}

func (l *pipeListener) Accept() (net.Conn, error) {
	select {
	case conn := <-l.conns:
		return conn, nil
	case <-l.done:
		return nil, net.ErrClosed
	}
}

func (l *pipeListener) Close() error {
	l.once.Do(func() { close(l.done) })
	return nil
}

func (l *pipeListener) Addr() net.Addr { return pipeAddr{} }

type pipeAddr struct{}

func (pipeAddr) Network() string { return "pipe" }
func (pipeAddr) String() string  { return agentAddress }
