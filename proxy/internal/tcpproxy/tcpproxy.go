// Package tcpproxy serves public databases. On their shared ports it terminates TLS with the certificate of the name
// the client asks for (SNI), refuses an address the database does not allow before the handshake completes, and
// passes the plain stream to one of the App's targets. PostgreSQL's SSLRequest is answered first, so clients that
// negotiate TLS the classic way work beside those that start with TLS directly. A MySQL or MariaDB has a port of its
// own, where the proxy is its TLS gate (mysql.go). Every apply also ends the connections a route no longer admits:
// those of a route that went, and those from an address its allowed addresses dropped.
package tcpproxy

import (
	"bufio"
	"bytes"
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/netip"
	"slices"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	"github.com/fastploy/fastploy/proxy/internal/certs"
	"github.com/fastploy/fastploy/proxy/internal/config"
	"github.com/fastploy/fastploy/proxy/internal/metrics"
	"github.com/fastploy/fastploy/proxy/internal/middleware"
)

const handshakeTimeout = 10 * time.Second

// postgresSSLRequest is the eight bytes a PostgreSQL client sends to ask for TLS.
var postgresSSLRequest = []byte{0, 0, 0, 8, 0x04, 0xd2, 0x16, 0x2f}

var (
	ErrUnknownName = errors.New("no TCP route for this name")
	ErrNotAllowed  = errors.New("address not allowed")
)

// Listeners opens and forgets listeners by name, so they survive an upgrade.
type Listeners interface {
	Listen(name, network, address string) (net.Listener, error)
	Forget(name string)
}

// Proxy serves every TCP route of the applied document.
type Proxy struct {
	listeners Listeners
	bind      string
	certs     func() *certs.Store
	metrics   *metrics.Metrics

	lock  sync.Mutex
	ports map[int]*port
	// sessions are the connections a route passed to a target, each ended once its route no longer admits it.
	sessions map[*session]struct{}

	connections sync.Map // net.Conn → struct{}
	open        sync.WaitGroup
}

type port struct {
	number   int
	listener net.Listener
	routes   atomic.Pointer[map[string]*route]
}

// gate is the port's MySQL route, which holds the port alone, or nil on a shared TLS port.
func (p *port) gate() *route {
	for _, r := range *p.routes.Load() {
		if r.config.Protocol == config.ProtocolMySQL {
			return r
		}
	}
	return nil
}

type route struct {
	config  config.TCPRoute
	allowed []netip.Prefix
	dialer  *net.Dialer
	next    atomic.Uint64
}

// session is a connection a route passed on: the client's address and both ends, closed together.
type session struct {
	port   int
	host   string
	route  string
	remote netip.Addr
	conns  []net.Conn
}

func New(listeners Listeners, bind string, store func() *certs.Store, tracker *metrics.Metrics) *Proxy {
	return &Proxy{listeners: listeners, bind: bind, certs: store, metrics: tracker, ports: map[int]*port{},
		sessions: map[*session]struct{}{}}
}

// Apply serves the routes: ports no route used before are opened, ports no route uses any more are closed, and
// connections already open carry on while their route still admits them. One whose route went, or whose address
// the route no longer allows, ends at once.
func (p *Proxy) Apply(routes []config.TCPRoute, sourceAddress string) error {
	byPort := map[int]map[string]*route{}
	for _, entry := range routes {
		if byPort[entry.Port] == nil {
			byPort[entry.Port] = map[string]*route{}
		}
		// The document was validated, so every address parses.
		allowed, _ := config.ParsePrefixes(entry.AllowedAddresses)
		byPort[entry.Port][entry.Host] = &route{config: entry, allowed: allowed, dialer: dialer(sourceAddress)}
	}

	p.lock.Lock()
	defer p.lock.Unlock()

	for number, routes := range byPort {
		current := p.ports[number]
		if current == nil {
			listener, err := p.listeners.Listen(listenerName(number), "tcp", net.JoinHostPort(p.bind, strconv.Itoa(number)))
			if err != nil {
				return fmt.Errorf("TCP port %d: %w", number, err)
			}
			current = &port{number: number, listener: listener}
			p.ports[number] = current
			go p.serve(current)
		} else {
			// A route the document keeps goes on with the next target in turn, not the first one again.
			for host, kept := range *current.routes.Load() {
				if next := routes[host]; next != nil {
					next.next.Store(kept.next.Load())
				}
			}
		}
		current.routes.Store(&routes)
	}
	for number, current := range p.ports {
		if byPort[number] == nil {
			current.listener.Close()
			p.listeners.Forget(listenerName(number))
			delete(p.ports, number)
		}
	}
	for s := range p.sessions {
		if !p.admits(s) {
			delete(p.sessions, s)
			for _, conn := range s.conns {
				conn.Close()
			}
		}
	}
	return nil
}

// admits says whether the routes being served still pass a session on: its route is the same, and allows its
// address. The caller holds the lock.
func (p *Proxy) admits(s *session) bool {
	current := p.ports[s.port]
	if current == nil {
		return false
	}
	found := (*current.routes.Load())[s.host]
	return found != nil && found.config.ID == s.route && middleware.Allowed(found.allowed, s.remote)
}

// begin records a session, unless an apply since its route was chosen ended its admission; end forgets it.
func (p *Proxy) begin(s *session) bool {
	p.lock.Lock()
	defer p.lock.Unlock()
	if !p.admits(s) {
		return false
	}
	p.sessions[s] = struct{}{}
	return true
}

func (p *Proxy) end(s *session) {
	p.lock.Lock()
	defer p.lock.Unlock()
	delete(p.sessions, s)
}

// Ports are the ports being served.
func (p *Proxy) Ports() []int {
	p.lock.Lock()
	defer p.lock.Unlock()

	numbers := make([]int, 0, len(p.ports))
	for number := range p.ports {
		numbers = append(numbers, number)
	}
	slices.Sort(numbers)
	return numbers
}

// Close stops accepting on every port.
func (p *Proxy) Close() {
	p.lock.Lock()
	defer p.lock.Unlock()

	for _, current := range p.ports {
		current.listener.Close()
	}
}

// Drain waits for open connections to end until the timeout, then closes them.
func (p *Proxy) Drain(timeout time.Duration) {
	finished := make(chan struct{})
	go func() {
		p.open.Wait()
		close(finished)
	}()
	select {
	case <-finished:
	case <-time.After(timeout):
		p.connections.Range(func(conn, _ any) bool {
			conn.(net.Conn).Close()
			return true
		})
		<-finished
	}
}

func listenerName(number int) string {
	return "tcp:" + strconv.Itoa(number)
}

func dialer(sourceAddress string) *net.Dialer {
	d := &net.Dialer{Timeout: 5 * time.Second, KeepAlive: 30 * time.Second}
	if addr, err := netip.ParseAddr(sourceAddress); err == nil {
		d.LocalAddr = &net.TCPAddr{IP: addr.AsSlice()}
	}
	return d
}

func (p *Proxy) serve(current *port) {
	for {
		conn, err := current.listener.Accept()
		if err != nil {
			if !errors.Is(err, net.ErrClosed) {
				slog.Error("TCP accept failed", "port", current.number, "error", err)
			}
			return
		}
		p.open.Add(1)
		p.connections.Store(conn, struct{}{})
		go func() {
			defer p.open.Done()
			defer p.connections.Delete(conn)
			defer conn.Close()
			p.handle(current, conn)
		}()
	}
}

func (p *Proxy) handle(current *port, conn net.Conn) {
	_ = conn.SetDeadline(time.Now().Add(handshakeTimeout))
	if gate := current.gate(); gate != nil {
		p.gate(current, gate, conn)
		return
	}
	reader := bufio.NewReader(conn)
	if start, err := reader.Peek(len(postgresSSLRequest)); err == nil && bytes.Equal(start, postgresSSLRequest) {
		_, _ = reader.Discard(len(postgresSSLRequest))
		if _, err := conn.Write([]byte{'S'}); err != nil {
			return
		}
	}

	var chosen *route
	tlsConn := tls.Server(&bufferedConn{Conn: conn, reader: reader}, &tls.Config{
		MinVersion: tls.VersionTLS12,
		GetConfigForClient: func(hello *tls.ClientHelloInfo) (*tls.Config, error) {
			found, config, err := p.configFor(current, hello)
			chosen = found
			return config, err
		},
	})
	if err := tlsConn.HandshakeContext(context.Background()); err != nil {
		slog.Debug("TCP handshake refused", "port", current.number, "remote", conn.RemoteAddr().String(), "error", err)
		return
	}
	_ = conn.SetDeadline(time.Time{})

	backend, err := p.dial(chosen)
	if err != nil {
		return
	}
	defer p.release(backend)
	p.pass(current, chosen, conn, tlsConn, backend)
}

// dial opens a connection to one of the route's targets, which Drain closes with the client's.
func (p *Proxy) dial(chosen *route) (net.Conn, error) {
	backend, err := chosen.dial()
	if err != nil {
		slog.Error("No target accepted the connection", "route", chosen.config.ID, "error", err)
		return nil, err
	}
	// Drain closes the target's side too, so neither copy outlives the window.
	p.connections.Store(backend, struct{}{})
	return backend, nil
}

func (p *Proxy) release(backend net.Conn) {
	p.connections.Delete(backend)
	backend.Close()
}

// pass copies between the client (stream, over conn) and the target while the route admits the client.
func (p *Proxy) pass(current *port, chosen *route, conn, stream, backend net.Conn) {
	remote, _ := netip.ParseAddrPort(conn.RemoteAddr().String())
	s := &session{port: current.number, host: chosen.config.Host, route: chosen.config.ID, remote: remote.Addr(),
		conns: []net.Conn{conn, backend}}
	if !p.begin(s) {
		return
	}
	defer p.end(s)
	done := p.metrics.TrackConnection(chosen.config.AppID, chosen.config.ID)
	defer done()
	pipe(stream, backend)
}

func (p *Proxy) configFor(current *port, hello *tls.ClientHelloInfo) (*route, *tls.Config, error) {
	routes := *current.routes.Load()
	found := routes[hello.ServerName]
	if found == nil {
		return nil, nil, fmt.Errorf("%q: %w", hello.ServerName, ErrUnknownName)
	}
	remote, _ := netip.ParseAddrPort(hello.Conn.RemoteAddr().String())
	if !middleware.Allowed(found.allowed, remote.Addr()) {
		return nil, nil, fmt.Errorf("%s: %w", remote.Addr(), ErrNotAllowed)
	}
	certificate, err := p.certs().Get(hello.ServerName)
	if err != nil {
		return nil, nil, err
	}
	config := &tls.Config{MinVersion: tls.VersionTLS12, Certificates: []tls.Certificate{*certificate}}
	// libpq 17 and later offer only the "postgresql" protocol when they start with TLS directly; any other
	// protocol a client offers is not chosen, which no database client minds.
	if slices.Contains(hello.SupportedProtos, "postgresql") {
		config.NextProtos = []string{"postgresql"}
	}
	return found, config, nil
}

// dial tries the targets in turn from the next one, so a stopped Replica costs a retry, not the connection.
func (r *route) dial() (net.Conn, error) {
	targets := r.config.Targets
	if len(targets) == 0 {
		return nil, errors.New("the route has no targets")
	}
	start := int(r.next.Add(1))
	var errs []error
	for i := range targets {
		target := targets[(start+i)%len(targets)]
		conn, err := r.dialer.Dial("tcp", target.Address)
		if err == nil {
			return conn, nil
		}
		errs = append(errs, err)
	}
	return nil, errors.Join(errs...)
}

func pipe(client, backend net.Conn) {
	var wg sync.WaitGroup
	wg.Go(func() {
		_, _ = io.Copy(backend, client)
		closeWrite(backend)
	})
	wg.Go(func() {
		_, _ = io.Copy(client, backend)
		closeWrite(client)
	})
	wg.Wait()
}

func closeWrite(conn net.Conn) {
	switch c := conn.(type) {
	case *net.TCPConn:
		_ = c.CloseWrite()
	case *tls.Conn:
		_ = c.CloseWrite()
	default:
		_ = conn.Close()
	}
}

// bufferedConn reads first what was peeked at.
type bufferedConn struct {
	net.Conn
	reader *bufio.Reader
}

func (c *bufferedConn) Read(b []byte) (int, error) {
	return c.reader.Read(b)
}
