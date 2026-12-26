package server

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"maps"
	"net"
	"net/http"
	"net/http/httputil"
	"net/netip"
	"net/url"
	"strconv"
	"sync"
	"time"

	"github.com/fastploy/fastploy/proxy/internal/clientip"
	"github.com/fastploy/fastploy/proxy/internal/pages"
)

const (
	StatusClientClosedRequest = 499
)

var (
	ErrorInvalidHostPattern = errors.New("invalid host pattern")
	ErrorDraining           = errors.New("target is draining")
)

type TargetState int

const (
	TargetStateAdding TargetState = iota
	TargetStateDraining
	TargetStateHealthy
	TargetStateUnhealthy
)

func (ts TargetState) String() string {
	switch ts {
	case TargetStateAdding:
		return "adding"
	case TargetStateDraining:
		return "draining"
	case TargetStateHealthy:
		return "healthy"
	case TargetStateUnhealthy:
		return "unhealthy"
	}
	return ""
}

type inflightRequest struct {
	cancel context.CancelCauseFunc
}

type inflightMap map[*http.Request]*inflightRequest

type HealthCheckConfig struct {
	// Path, when empty, makes the check a TCP connect.
	Path     string
	Port     int
	Interval time.Duration
	Timeout  time.Duration
	Host     string
}

// TargetOptions are what a route asks of its targets. They compare with ==, so a new document that leaves them
// alone keeps the running targets.
type TargetOptions struct {
	HealthCheckConfig   HealthCheckConfig
	ResponseTimeout     time.Duration
	BufferRequests      bool
	BufferResponses     bool
	MaxMemoryBufferSize int64
	MaxRequestBodySize  int64
	MaxResponseBodySize int64
	// SourceAddress, when set, is the local address connections to the target leave from.
	SourceAddress string
}

func (to TargetOptions) dialer() *net.Dialer {
	dialer := &net.Dialer{Timeout: 5 * time.Second, KeepAlive: 30 * time.Second}
	if addr, err := netip.ParseAddr(to.SourceAddress); err == nil {
		dialer.LocalAddr = &net.TCPAddr{IP: addr.AsSlice()}
	}
	return dialer
}

// attempt is one try at sending a request; a request that failed to reach its target before anything was sent
// may be tried once more on another target.
type attempt struct {
	retryable bool
	retry     bool
}

type contextKeyAttempt struct{}

type Target struct {
	address      string
	targetURL    *url.URL
	options      TargetOptions
	proxyHandler http.Handler
	transport    *http.Transport

	state        TargetState
	inflight     inflightMap
	inflightLock sync.Mutex

	healthcheck *HealthCheck
}

func NewTarget(address string, options TargetOptions) (*Target, error) {
	uri, err := parseTargetURL(address)
	if err != nil {
		return nil, err
	}

	target := &Target{
		address:   address,
		targetURL: uri,
		options:   options,

		state:    TargetStateAdding,
		inflight: inflightMap{},
	}

	target.transport = &http.Transport{
		DialContext:           options.dialer().DialContext,
		MaxIdleConnsPerHost:   MaxIdleConnsPerHost,
		IdleConnTimeout:       90 * time.Second,
		ResponseHeaderTimeout: options.ResponseTimeout,
	}
	target.proxyHandler = target.createProxyHandler()

	if options.BufferResponses {
		target.proxyHandler = WithResponseBufferMiddleware(options.MaxMemoryBufferSize, options.MaxResponseBodySize, target.proxyHandler)
	}
	if options.BufferRequests {
		target.proxyHandler = WithRequestBufferMiddleware(options.MaxMemoryBufferSize, options.MaxRequestBodySize, target.proxyHandler)
	}

	return target, nil
}

func (t *Target) Address() string {
	return t.address
}

func (t *Target) State() TargetState {
	t.inflightLock.Lock()
	defer t.inflightLock.Unlock()

	return t.state
}

func (t *Target) StartRequest(req *http.Request) (*http.Request, error) {
	t.inflightLock.Lock()
	defer t.inflightLock.Unlock()

	if t.state == TargetStateDraining {
		return nil, ErrorDraining
	}

	ctx, cancel := context.WithCancelCause(req.Context())
	req = req.WithContext(ctx)

	inflightRequest := &inflightRequest{cancel: cancel}
	t.inflight[req] = inflightRequest

	return req, nil
}

// SendRequest proxies a request StartRequest registered. It returns true, having written nothing, when the target
// refused the connection and the request may be tried once more elsewhere.
func (t *Target) SendRequest(w http.ResponseWriter, req *http.Request, retryable bool) bool {
	LoggingRequestContext(req).Target = t.Address()

	defer t.endInflightRequest(req)

	state := &attempt{retryable: retryable}
	req = req.WithContext(context.WithValue(req.Context(), contextKeyAttempt{}, state))

	tw := newTargetResponseWriter(w)
	t.proxyHandler.ServeHTTP(tw, req)
	return state.retry
}

// Drain stops new requests and waits for the open ones, WebSockets included, until the timeout; then it cancels the
// rest. WebSockets stay for the drain window, so a deploy does not cut every live connection the moment the old Replica
// leaves the pool.
func (t *Target) Drain(timeout time.Duration) {
	originalState := t.updateState(TargetStateDraining)
	if originalState == TargetStateDraining {
		return
	}
	defer t.updateState(originalState)

	deadline := time.After(timeout)
	toCancel := t.pendingRequestsToCancel()

WAIT_FOR_REQUESTS_TO_COMPLETE:
	for req := range toCancel {
		select {
		case <-req.Context().Done():
		case <-deadline:
			break WAIT_FOR_REQUESTS_TO_COMPLETE
		}
	}

	for _, inflight := range toCancel {
		inflight.cancel(ErrorDraining)
	}
}

// BeginHealthChecks starts checking the target, unless it is already being checked.
func (t *Target) BeginHealthChecks() {
	t.withInflightLock(func() {
		if t.healthcheck != nil {
			return
		}

		config := t.options.HealthCheckConfig
		t.healthcheck = NewHealthCheck(t, t.probe(), config.Interval, config.Timeout)
	})
}

func (t *Target) StopHealthChecks() {
	t.withInflightLock(func() {
		if t.healthcheck != nil {
			t.healthcheck.Close()
			t.healthcheck = nil
		}
	})
}

func (t *Target) HealthCheckCompleted(success bool) {
	var previousState, newState TargetState

	t.withInflightLock(func() {
		previousState = t.state

		switch {
		case success && t.state != TargetStateDraining:
			t.state = TargetStateHealthy
		case !success && t.state == TargetStateHealthy:
			t.state = TargetStateUnhealthy
		}

		newState = t.state
	})

	if newState != previousState {
		slog.Info("Target health updated", "target", t.Address(), "state", newState.String(), "was", previousState.String())
	}
}

func (t *Target) probe() Probe {
	config := t.options.HealthCheckConfig
	address := t.targetURL.Host
	if config.Port > 0 {
		host, _, err := net.SplitHostPort(address)
		if err != nil {
			host = address
		}
		address = net.JoinHostPort(host, strconv.Itoa(config.Port))
	}

	if config.Path == "" {
		return &TCPProbe{Address: address, Dialer: t.options.dialer()}
	}

	endpoint := &url.URL{Scheme: "http", Host: address}
	return &HTTPProbe{
		Endpoint: endpoint.JoinPath(config.Path),
		Host:     config.Host,
		Client:   &http.Client{Transport: t.transport},
	}
}

func (t *Target) createProxyHandler() http.Handler {
	bufferPool := NewBufferPool(ProxyBufferSize)

	return &httputil.ReverseProxy{
		BufferPool:   bufferPool,
		Rewrite:      t.rewrite,
		ErrorHandler: t.handleProxyError,
		Transport:    t.transport,
	}
}

func (t *Target) rewrite(req *httputil.ProxyRequest) {
	forwardHeaders(req)

	req.SetURL(t.targetURL)
	req.Out.Host = req.In.Host

	// Ensure query params are preserved exactly, including those we could not
	// parse.
	//
	// By default, httputil.ReverseProxy will drop unparseable query params to
	// guard against parameter smuggling attacks
	// (https://github.com/golang/go/issues/54663).
	//
	// One example of this is the use of semicolons in query params. Given a URL
	// like:
	//
	//   /path?p=a;b
	//
	// Some platforms interpret these params as equivalent to `p=a` and `b=`,
	// while others interpret it as a single query param: `p=a;b`. Because of this
	// confusion, Go's default behaviour is to drop the parameter entirely,
	// effectively turning our URL into just `/path`.
	//
	// However, any changes to the query params could break applications that
	// depend on them, so we should avoid doing this, and strive to be as
	// transparent as possible.
	//
	// In our case, we don't make any decisions based on the query params, so it's
	// safe for us to pass them through verbatim.
	req.Out.URL.RawQuery = req.In.URL.RawQuery
}

// forwardHeaders sets X-Forwarded-For, -Proto and -Host. From Cloudflare, its X-Forwarded-For is kept with the
// source appended, and its X-Forwarded-Proto and -Host are kept; from any other source the clientip middleware
// already removed them, so they describe this connection alone.
func forwardHeaders(req *httputil.ProxyRequest) {
	fromCloudflare := clientip.SourceOf(req.In).FromCloudflare
	if fromCloudflare {
		req.Out.Header["X-Forwarded-For"] = req.In.Header["X-Forwarded-For"]
	}

	req.SetXForwarded()

	if fromCloudflare {
		if proto := req.In.Header.Get("X-Forwarded-Proto"); proto != "" {
			req.Out.Header.Set("X-Forwarded-Proto", proto)
		}
		if host := req.In.Header.Get("X-Forwarded-Host"); host != "" {
			req.Out.Header.Set("X-Forwarded-Host", host)
		}
	}
}

func (t *Target) handleProxyError(w http.ResponseWriter, r *http.Request, err error) {
	if isDialError(err) {
		// Nothing reached the target: take it out of the pool now rather than at its next check.
		t.HealthCheckCompleted(false)
		if state, ok := r.Context().Value(contextKeyAttempt{}).(*attempt); ok && state.retryable {
			slog.Info("Target refused the connection; retrying elsewhere", "target", t.Address(), "path", r.URL.Path, "error", err)
			state.retry = true
			return
		}
	}

	if t.isRequestEntityTooLarge(err) {
		pages.SetErrorResponse(w, r, http.StatusRequestEntityTooLarge, nil)
		return
	}

	if t.isRequestBodyTimeout(err) || requestBodyTimedOut(r) {
		slog.Info("Timed out reading request body", "target", t.Address(), "path", r.URL.Path, "error", err)
		pages.SetErrorResponse(w, r, http.StatusRequestTimeout, nil)
		return
	}

	if t.isGatewayTimeout(err) {
		pages.SetErrorResponse(w, r, http.StatusGatewayTimeout, nil)
		return
	}

	if t.isDraining(err) {
		slog.Info("Request cancelled due to draining", "target", t.Address(), "path", r.URL.Path)
		pages.SetErrorResponse(w, r, http.StatusGatewayTimeout, nil)
		return
	}

	if t.isClientCancellation(err) {
		// The client has disconnected so will not see the response, but we
		// still want to set it for the sake of the logs.
		w.WriteHeader(StatusClientClosedRequest)
		return
	}

	if isChunkedEncodingError(err) {
		slog.Info("Malformed request", "target", t.Address(), "path", r.URL.Path, "error", err)
		pages.SetErrorResponse(w, r, http.StatusBadRequest, nil)
		return
	}

	slog.Error("Error while proxying", "target", t.Address(), "path", r.URL.Path, "error", err)
	pages.SetErrorResponse(w, r, http.StatusBadGateway, nil)
}

func isDialError(err error) bool {
	opErr, ok := errors.AsType[*net.OpError](err)
	return ok && opErr.Op == "dial"
}

func (t *Target) isRequestEntityTooLarge(err error) bool {
	var maxBytesError *http.MaxBytesError
	return errors.As(err, &maxBytesError)
}

func (t *Target) isRequestBodyTimeout(err error) bool {
	return errors.Is(err, ErrRequestBodyTimeout)
}

func (t *Target) isGatewayTimeout(err error) bool {
	if netErr, ok := errors.AsType[net.Error](err); ok {
		return netErr.Timeout()
	}
	return false
}

func (t *Target) isClientCancellation(err error) bool {
	return errors.Is(err, context.Canceled)
}

func (t *Target) isDraining(err error) bool {
	return errors.Is(err, ErrorDraining)
}

func (t *Target) updateState(state TargetState) TargetState {
	t.inflightLock.Lock()
	defer t.inflightLock.Unlock()

	originalState := t.state
	t.state = state

	return originalState
}

func (t *Target) endInflightRequest(req *http.Request) {
	t.inflightLock.Lock()
	defer t.inflightLock.Unlock()

	inflightRequest, ok := t.inflight[req]
	if ok {
		inflightRequest.cancel(nil)
		delete(t.inflight, req)
	}
}

func (t *Target) pendingRequestsToCancel() inflightMap {
	// We use a copy of the inflight map to iterate over while draining, so that
	// we don't need to lock it the whole time, which could interfere with the
	// locking that happens when requests end.
	t.inflightLock.Lock()
	defer t.inflightLock.Unlock()

	result := inflightMap{}
	maps.Copy(result, t.inflight)
	return result
}

func (t *Target) withInflightLock(fn func()) {
	t.inflightLock.Lock()
	defer t.inflightLock.Unlock()

	fn()
}

func parseTargetURL(address string) (*url.URL, error) {
	host, port, err := net.SplitHostPort(address)
	if err != nil || host == "" || port == "" {
		return nil, fmt.Errorf("%s: %w", address, ErrorInvalidHostPattern)
	}

	return &url.URL{Scheme: "http", Host: address}, nil
}

type targetResponseWriter struct {
	http.ResponseWriter
	header        http.Header
	headerWritten bool
}

func newTargetResponseWriter(w http.ResponseWriter) *targetResponseWriter {
	return &targetResponseWriter{
		ResponseWriter: w,
		header:         http.Header{},
	}
}

func (w *targetResponseWriter) Header() http.Header {
	return w.header
}

func (w *targetResponseWriter) WriteHeader(statusCode int) {
	if !isFinalStatus(statusCode) {
		w.writeInformationalHeader(statusCode)
		return
	}

	maps.Copy(w.ResponseWriter.Header(), w.header)

	w.ResponseWriter.WriteHeader(statusCode)
	w.headerWritten = true
}

// writeInformationalHeader sends a 1xx response with its own headers, then takes them back out: net/http keeps the
// header map after a 1xx, and they would go out again with the final response.
func (w *targetResponseWriter) writeInformationalHeader(statusCode int) {
	header := w.ResponseWriter.Header()
	saved := header.Clone()
	maps.Copy(header, w.header)

	w.ResponseWriter.WriteHeader(statusCode)

	clear(header)
	maps.Copy(header, saved)
}

func (w *targetResponseWriter) Write(b []byte) (int, error) {
	if !w.headerWritten {
		w.WriteHeader(http.StatusOK)
	}

	return w.ResponseWriter.Write(b)
}

func (w *targetResponseWriter) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	hijacker, ok := w.ResponseWriter.(http.Hijacker)
	if !ok {
		return nil, nil, errors.New("ResponseWriter does not implement http.Hijacker")
	}

	return hijacker.Hijack()
}

func (w *targetResponseWriter) Flush() {
	flusher, ok := w.ResponseWriter.(http.Flusher)
	if ok {
		flusher.Flush()
	}
}
