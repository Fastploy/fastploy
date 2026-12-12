package server

import (
	"bufio"
	"context"
	"errors"
	"log/slog"
	"net"
	"net/http"
	"time"

	"github.com/fastploy/fastploy/proxy/internal/metrics"
)

type contextKey string

var contextKeyRequestContext = contextKey("request-context")

type loggingRequestContext struct {
	AppID   string
	RouteID string
	Target  string
	// ProxyAnswered: the proxy answered instead of the App, with its traffic protection's refusal or the redirect to
	// HTTPS, so the App's figures leave the request out.
	ProxyAnswered bool
}

type LoggingMiddleware struct {
	logger    *slog.Logger
	metrics   *metrics.Metrics
	httpPort  int
	httpsPort int
	next      http.Handler
}

func WithLoggingMiddleware(logger *slog.Logger, tracker *metrics.Metrics, httpPort, httpsPort int, next http.Handler) http.Handler {
	return &LoggingMiddleware{
		logger:    logger,
		metrics:   tracker,
		httpPort:  httpPort,
		httpsPort: httpsPort,
		next:      next,
	}
}

func LoggingRequestContext(r *http.Request) *loggingRequestContext {
	lrc, ok := r.Context().Value(contextKeyRequestContext).(*loggingRequestContext)
	if !ok {
		return &loggingRequestContext{}
	}
	return lrc
}

func (h *LoggingMiddleware) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	writer := newLoggerResponseWriter(w)

	var loggingRequestContext loggingRequestContext
	ctx := context.WithValue(r.Context(), contextKeyRequestContext, &loggingRequestContext)
	r = r.WithContext(ctx)

	started := time.Now()

	defer func() {
		elapsed := time.Since(started)

		port := h.httpPort
		scheme := "http"
		if r.TLS != nil {
			port = h.httpsPort
			scheme = "https"
		}

		clientAddr, clientPort, err := net.SplitHostPort(r.RemoteAddr)
		if err != nil {
			clientAddr = r.RemoteAddr
			clientPort = ""
		}

		remoteAddr := r.Header.Get("X-Forwarded-For")
		if remoteAddr == "" {
			remoteAddr = clientAddr
		}

		attrs := []slog.Attr{
			slog.String("host", r.Host),
			slog.Int("port", port),
			slog.String("path", r.URL.Path),
			slog.String("request_id", r.Header.Get("X-Request-ID")),
			slog.Int("status", writer.statusCode),
			slog.String("app_id", loggingRequestContext.AppID),
			slog.String("route_id", loggingRequestContext.RouteID),
			slog.String("target", loggingRequestContext.Target),
			slog.Int64("duration", elapsed.Nanoseconds()),
			slog.String("method", r.Method),
			slog.Int64("req_content_length", r.ContentLength),
			slog.String("req_content_type", r.Header.Get("Content-Type")),
			slog.Int64("resp_content_length", writer.bytesWritten),
			slog.String("resp_content_type", writer.Header().Get("Content-Type")),
			slog.String("client_addr", clientAddr),
			slog.String("client_port", clientPort),
			slog.String("remote_addr", remoteAddr),
			slog.String("user_agent", r.Header.Get("User-Agent")),
			slog.String("proto", r.Proto),
			slog.String("scheme", scheme),
		}

		// Debug, so a Server's journal and syslog do not take a line per request (the counts are in metrics), and
		// never the query string, which can carry an App's reset links and tokens.
		h.logger.LogAttrs(context.Background(), slog.LevelDebug, "Request", attrs...)

		if h.metrics != nil {
			h.metrics.TrackRequest(loggingRequestContext.AppID, loggingRequestContext.RouteID, r.Method, writer.statusCode, elapsed,
				loggingRequestContext.ProxyAnswered)
		}
	}()

	h.next.ServeHTTP(writer, r)
}

type loggerResponseWriter struct {
	http.ResponseWriter
	statusCode   int
	bytesWritten int64
}

func newLoggerResponseWriter(w http.ResponseWriter) *loggerResponseWriter {
	return &loggerResponseWriter{w, http.StatusOK, 0}
}

// WriteHeader records the status code.
func (r *loggerResponseWriter) WriteHeader(statusCode int) {
	r.statusCode = statusCode
	r.ResponseWriter.WriteHeader(statusCode)
}

// Write counts the bytes written.
func (r *loggerResponseWriter) Write(b []byte) (int, error) {
	bytesWritten, err := r.ResponseWriter.Write(b)
	r.bytesWritten += int64(bytesWritten)
	return bytesWritten, err
}

func (r *loggerResponseWriter) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	hijacker, ok := r.ResponseWriter.(http.Hijacker)
	if !ok {
		return nil, nil, errors.New("ResponseWriter does not implement http.Hijacker")
	}

	con, rw, err := hijacker.Hijack()
	if err == nil {
		r.statusCode = http.StatusSwitchingProtocols
	}
	return con, rw, err
}

func (r *loggerResponseWriter) Unwrap() http.ResponseWriter {
	return r.ResponseWriter
}

func (r *loggerResponseWriter) Flush() {
	flusher, ok := r.ResponseWriter.(http.Flusher)
	if ok {
		flusher.Flush()
	}
}
