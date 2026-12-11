package server

import (
	"context"
	"crypto/rand"
	"crypto/tls"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"sync"
	"sync/atomic"
	"time"

	"github.com/fastploy/fastploy/proxy/internal/certs"
	"github.com/fastploy/fastploy/proxy/internal/clientip"
	"github.com/fastploy/fastploy/proxy/internal/config"
	"github.com/fastploy/fastploy/proxy/internal/metrics"
	"github.com/fastploy/fastploy/proxy/internal/pages"
	"github.com/fastploy/fastploy/proxy/internal/tcpproxy"
	"github.com/fastploy/fastploy/proxy/internal/upgrade"
)

// Config is where the process listens and keeps its state.
type Config struct {
	HTTPAddr      string
	HTTPSAddr     string
	MetricsAddr   string
	ControlSocket string
	StatePath     string
	// TCPBind is the address TCP routes listen on, empty for every address.
	TCPBind string

	ReadHeaderTimeout  time.Duration
	IdleTimeout        time.Duration
	RequestBodyTimeout time.Duration
}

// Server is the whole proxy: its listeners, the HTTP router, the TCP routes and the applied document.
type Server struct {
	config   Config
	upgrader *upgrade.Upgrader
	trust    *clientip.Trust
	metrics  *metrics.Metrics
	router   *Router
	tcp      *tcpproxy.Proxy
	tickets  *ticketKeys

	applyLock sync.Mutex
	document  atomic.Pointer[config.Document]

	servers   []*http.Server
	listeners []net.Listener
	conns     connTracker
}

func New(cfg Config, upgrader *upgrade.Upgrader) *Server {
	trusted, _ := config.ParsePrefixes(clientip.CompiledCloudflare)
	tracker := metrics.New()
	s := &Server{
		config:   cfg,
		upgrader: upgrader,
		trust:    clientip.NewTrust(trusted),
		metrics:  tracker,
	}
	s.tcp = tcpproxy.New(upgrader, cfg.TCPBind, func() *certs.Store { return s.router.Certificates() }, tracker)
	return s
}

// Start restores the saved document, opens every listener (the parent's, after an upgrade) and serves.
func (s *Server) Start() error {
	httpsListener, err := s.upgrader.Listen("https", "tcp", s.config.HTTPSAddr)
	if err != nil {
		return err
	}
	s.router = NewRouter(s.metrics, portOf(httpsListener))

	keys, err := newTicketKeys(s.upgrader.Data())
	if err != nil {
		return err
	}
	s.tickets = keys

	if err := s.restore(); err != nil {
		return err
	}

	httpListener, err := s.upgrader.Listen("http", "tcp", s.config.HTTPAddr)
	if err != nil {
		return err
	}
	handler := s.buildHandler(portOf(httpListener), portOf(httpsListener))

	tlsConfig := &tls.Config{
		MinVersion:     tls.VersionTLS12,
		NextProtos:     []string{"h2", "http/1.1"},
		GetCertificate: s.router.GetCertificate,
	}
	s.tickets.apply(tlsConfig)

	s.serve(httpListener, &http.Server{Handler: handler}, false)
	s.serve(httpsListener, &http.Server{Handler: handler, TLSConfig: tlsConfig}, true)

	if s.config.MetricsAddr != "" {
		listener, err := s.upgrader.Listen("metrics", "tcp", s.config.MetricsAddr)
		if err != nil {
			return err
		}
		s.serve(listener, &http.Server{Handler: s.metrics.Handler()}, false)
	}

	control, err := s.upgrader.Listen("control", "unix", s.config.ControlSocket)
	if err != nil {
		return err
	}
	if err := os.Chmod(s.config.ControlSocket, 0o600); err != nil {
		return err
	}
	s.serve(control, &http.Server{Handler: s.controlHandler()}, false)

	s.upgrader.CloseUnused()
	go s.tickets.rotate()

	slog.Info("Proxy started", "http", httpListener.Addr().String(), "https", httpsListener.Addr().String(), "revision", s.Revision())
	return nil
}

func (s *Server) serve(listener net.Listener, server *http.Server, useTLS bool) {
	server.ReadHeaderTimeout = s.config.ReadHeaderTimeout
	server.IdleTimeout = s.config.IdleTimeout
	server.ErrorLog = slog.NewLogLogger(slog.Default().Handler(), slog.LevelDebug)
	server.ConnState = s.conns.track
	s.servers = append(s.servers, server)
	s.listeners = append(s.listeners, listener)
	go func() {
		var err error
		if useTLS {
			err = server.ServeTLS(listener, "", "")
		} else {
			err = server.Serve(listener)
		}
		if err != nil && !errors.Is(err, http.ErrServerClosed) && !errors.Is(err, net.ErrClosed) {
			slog.Error("Server stopped serving", "address", listener.Addr().String(), "error", err)
		}
	}()
}

func (s *Server) buildHandler(httpPort, httpsPort int) http.Handler {
	var handler http.Handler

	// Handlers run in the inverse order.
	handler = s.router
	handler = pages.Middleware(handler)
	handler = WithRequestBodyTimeoutMiddleware(s.config.RequestBodyTimeout, handler)
	handler = WithLoggingMiddleware(slog.Default(), s.metrics, httpPort, httpsPort, handler)
	handler = WithRequestIDMiddleware(handler)
	handler = WithRequestStartMiddleware(handler)
	handler = clientip.Middleware(s.trust, handler)

	return handler
}

// restore applies the saved document as it was, every target healthy, with the control plane reachable or not.
// Without one, as on a first boot, or with a damaged one, it serves nothing and trusts the compiled-in Cloudflare
// ranges until the Agent, which compares revisions, sends its document.
func (s *Server) restore() error {
	doc, err := config.Load(s.config.StatePath)
	if errors.Is(err, config.ErrDamaged) {
		slog.Error("The saved state is damaged; waiting for the Agent's document", "error", err)
		return nil
	}
	if err != nil {
		return err
	}
	if doc == nil {
		slog.Info("No saved state; waiting for the first document", "path", s.config.StatePath)
		return nil
	}
	store, _ := certs.Load(doc, false)
	plan := s.router.Prepare(doc, store, true)
	if err := s.tcp.Apply(doc.TCPRoutes, doc.SourceAddress); err != nil {
		plan.Abort()
		return err
	}
	s.commit(doc, plan)
	slog.Info("Restored saved state", "path", s.config.StatePath, "revision", doc.Revision)
	return nil
}

// ApplyResult is what an apply reports: the revision now served, and new targets that were not healthy in time.
type ApplyResult struct {
	Revision  string `json:"revision"`
	Unhealthy string `json:"unhealthy,omitempty"`
}

// Apply serves a new document: it loads its certificates, waits for its new targets' health checks, saves it,
// and swaps it in at once. A document whose certificates cannot be read or whose ports cannot be opened is
// refused, and the previous one keeps serving.
func (s *Server) Apply(doc *config.Document) (ApplyResult, error) {
	s.applyLock.Lock()
	defer s.applyLock.Unlock()

	store, err := certs.Load(doc, true)
	if err != nil {
		return ApplyResult{}, err
	}

	plan := s.router.Prepare(doc, store, false)
	result := ApplyResult{Revision: doc.Revision}
	if err := plan.WaitUntilHealthy(doc.HealthTimeout.Or(config.DefaultHealthTimeout)); err != nil {
		slog.Warn("Applying with targets that are not healthy yet", "revision", doc.Revision, "error", err)
		result.Unhealthy = err.Error()
	}

	if err := config.Save(s.config.StatePath, doc); err != nil {
		plan.Abort()
		return ApplyResult{}, fmt.Errorf("saving the document: %w", err)
	}
	if err := s.tcp.Apply(doc.TCPRoutes, doc.SourceAddress); err != nil {
		plan.Abort()
		return ApplyResult{}, err
	}
	s.commit(doc, plan)
	slog.Info("Applied", "revision", doc.Revision, "routes", len(doc.Routes), "tcp_routes", len(doc.TCPRoutes))
	return result, nil
}

func (s *Server) commit(doc *config.Document, plan *Plan) {
	trusted, _ := config.ParsePrefixes(doc.TrustedProxies.Cloudflare)
	s.trust.Set(trusted)
	s.router.Commit(plan)
	s.document.Store(doc)
}

// Revision is the applied document's revision, empty before the first one.
func (s *Server) Revision() string {
	if doc := s.document.Load(); doc != nil {
		return doc.Revision
	}
	return ""
}

// Document is the applied document, nil before the first one.
func (s *Server) Document() *config.Document {
	return s.document.Load()
}

// DrainTimeout is the applied document's drain window.
func (s *Server) DrainTimeout() time.Duration {
	if doc := s.document.Load(); doc != nil {
		return doc.DrainTimeout.Or(config.DefaultDrainTimeout)
	}
	return config.DefaultDrainTimeout
}

// TicketKeys are the TLS session-ticket keys, for the process an upgrade starts.
func (s *Server) TicketKeys() []byte {
	return s.tickets.encode()
}

// Shutdown stops accepting on every listener, then waits for open requests, WebSockets and TCP connections until
// the drain window ends, and closes what is left.
//
// http.Server.Shutdown alone would drop requests: once it starts, a connection that reads a request, even the
// first one on a connection accepted a moment earlier, closes without answering. So the listeners close first and
// keep-alives stop, every connection answers what it reads with Connection: close, and Shutdown comes only once no
// HTTP/1 connection is left mid-request, to end HTTP/2 connections with GOAWAY.
func (s *Server) Shutdown() {
	timeout := s.DrainTimeout()
	deadline := time.Now().Add(timeout)
	ctx, cancel := context.WithDeadline(context.Background(), deadline)
	defer cancel()

	s.tcp.Close()
	for _, listener := range s.listeners {
		_ = listener.Close()
	}
	for _, server := range s.servers {
		server.SetKeepAlivesEnabled(false)
	}

	var wg sync.WaitGroup
	wg.Go(func() { s.tcp.Drain(timeout) })
	wg.Go(func() {
		for s.conns.busy() > 0 && time.Now().Before(deadline) {
			time.Sleep(10 * time.Millisecond)
		}
		var servers sync.WaitGroup
		for _, server := range s.servers {
			servers.Go(func() {
				if err := server.Shutdown(ctx); err != nil {
					_ = server.Close()
				}
			})
		}
		servers.Wait()
		// Requests finished against targets that still took them; WebSockets, which no server tracks once
		// hijacked, stay open until the window ends.
		s.router.Drain(max(time.Until(deadline), 0))
	})
	wg.Wait()
	s.router.Dispose()
	slog.Info("Proxy stopped")
}

// connTracker knows each connection's state, to tell when no HTTP/1 connection is mid-request.
type connTracker struct {
	lock  sync.Mutex
	conns map[net.Conn]http.ConnState
}

func (t *connTracker) track(conn net.Conn, state http.ConnState) {
	t.lock.Lock()
	defer t.lock.Unlock()

	if t.conns == nil {
		t.conns = map[net.Conn]http.ConnState{}
	}
	switch state {
	case http.StateHijacked, http.StateClosed:
		delete(t.conns, conn)
	default:
		t.conns[conn] = state
	}
}

// busy counts HTTP/1 connections that are reading or serving a request, or that have not sent their first one.
func (t *connTracker) busy() int {
	t.lock.Lock()
	defer t.lock.Unlock()

	busy := 0
	for conn, state := range t.conns {
		if (state == http.StateNew || state == http.StateActive) && !isHTTP2(conn) {
			busy++
		}
	}
	return busy
}

func isHTTP2(conn net.Conn) bool {
	tlsConn, ok := conn.(*tls.Conn)
	return ok && tlsConn.ConnectionState().NegotiatedProtocol == "h2"
}

func portOf(listener net.Listener) int {
	if addr, ok := listener.Addr().(*net.TCPAddr); ok {
		return addr.Port
	}
	return 0
}

// ticketKeys are the TLS session-ticket keys: a new one each day, the previous two still accepted, and all of them
// handed to the process an upgrade starts, so resumed sessions survive it.
type ticketKeys struct {
	lock    sync.Mutex
	keys    [][32]byte
	configs []*tls.Config
}

const (
	maxTicketKeys       = 3
	ticketRotationEvery = 24 * time.Hour
)

func newTicketKeys(inherited []byte) (*ticketKeys, error) {
	t := &ticketKeys{}
	for len(inherited) >= 32 && len(t.keys) < maxTicketKeys {
		t.keys = append(t.keys, [32]byte(inherited[:32]))
		inherited = inherited[32:]
	}
	if len(t.keys) == 0 {
		var key [32]byte
		if _, err := rand.Read(key[:]); err != nil {
			return nil, err
		}
		t.keys = append(t.keys, key)
	}
	return t, nil
}

func (t *ticketKeys) apply(config *tls.Config) {
	t.lock.Lock()
	defer t.lock.Unlock()

	t.configs = append(t.configs, config)
	config.SetSessionTicketKeys(t.keys)
}

func (t *ticketKeys) rotate() {
	for range time.Tick(ticketRotationEvery) {
		var key [32]byte
		if _, err := rand.Read(key[:]); err != nil {
			continue
		}
		t.lock.Lock()
		t.keys = append([][32]byte{key}, t.keys...)[:min(len(t.keys)+1, maxTicketKeys)]
		for _, config := range t.configs {
			config.SetSessionTicketKeys(t.keys)
		}
		t.lock.Unlock()
	}
}

func (t *ticketKeys) encode() []byte {
	t.lock.Lock()
	defer t.lock.Unlock()

	data := make([]byte, 0, len(t.keys)*32)
	for _, key := range t.keys {
		data = append(data, key[:]...)
	}
	return data
}
