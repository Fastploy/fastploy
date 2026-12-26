package server

import (
	"bytes"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/fastploy/fastploy/proxy/internal/metrics"
)

func TestMiddleware_LoggingMiddleware(t *testing.T) {
	out := &strings.Builder{}
	logger := slog.New(slog.NewJSONHandler(out, &slog.HandlerOptions{Level: slog.LevelDebug}))
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		LoggingRequestContext(r).AppID = "app-1"
		LoggingRequestContext(r).RouteID = "route-1"
		LoggingRequestContext(r).Target = "upstream:3000"

		w.Header().Set("Content-Type", "text/html")
		w.Header().Set("Cache-Control", "public, max-age=3600")
		w.Header().Set("X-Custom", "goodbye")
		w.WriteHeader(http.StatusCreated)
		fmt.Fprintln(w, "goodbye")
	})

	tracker := metrics.New()
	middleware := WithLoggingMiddleware(logger, tracker, 80, 443, handler)

	req := httptest.NewRequest("POST", "http://app.example.com/somepath?q=ok", bytes.NewReader([]byte("hello")))
	req.Header.Set("X-Request-ID", "request-id")
	req.Header.Set("X-Forwarded-For", "192.168.1.1")
	req.Header.Set("User-Agent", "Robot/1")
	req.Header.Set("Content-Type", "application/json")

	middleware.ServeHTTP(httptest.NewRecorder(), req)

	logline := struct {
		Message           string `json:"msg"`
		Level             string `json:"level"`
		RequestID         string `json:"request_id"`
		Host              string `json:"host"`
		Port              int    `json:"port"`
		Path              string `json:"path"`
		Method            string `json:"method"`
		Status            int    `json:"status"`
		ClientAddr        string `json:"client_addr"`
		ClientPort        string `json:"client_port"`
		RemoteAddr        string `json:"remote_addr"`
		UserAgent         string `json:"user_agent"`
		ReqContentLength  int64  `json:"req_content_length"`
		ReqContentType    string `json:"req_content_type"`
		RespContentLength int64  `json:"resp_content_length"`
		RespContentType   string `json:"resp_content_type"`
		AppID             string `json:"app_id"`
		RouteID           string `json:"route_id"`
		Target            string `json:"target"`
		Proto             string `json:"proto"`
		Scheme            string `json:"scheme"`
	}{}

	err := json.NewDecoder(strings.NewReader(out.String())).Decode(&logline)
	require.NoError(t, err)

	assert.Equal(t, "Request", logline.Message)
	assert.Equal(t, "DEBUG", logline.Level)
	assert.Equal(t, "request-id", logline.RequestID)
	assert.Equal(t, "app.example.com", logline.Host)
	assert.Equal(t, 80, logline.Port)
	assert.Equal(t, "/somepath", logline.Path)
	assert.Equal(t, "POST", logline.Method)
	assert.Equal(t, http.StatusCreated, logline.Status)
	assert.Equal(t, "192.0.2.1", logline.ClientAddr)
	assert.Equal(t, "1234", logline.ClientPort)
	assert.Equal(t, "192.168.1.1", logline.RemoteAddr)
	assert.Equal(t, "Robot/1", logline.UserAgent)
	assert.Equal(t, "application/json", logline.ReqContentType)
	assert.Equal(t, "text/html", logline.RespContentType)
	assert.NotContains(t, out.String(), "q=ok")
	assert.Equal(t, int64(5), logline.ReqContentLength)
	assert.Equal(t, int64(8), logline.RespContentLength)
	assert.Equal(t, "upstream:3000", logline.Target)
	assert.Equal(t, "app-1", logline.AppID)
	assert.Equal(t, "route-1", logline.RouteID)
	assert.Equal(t, uint64(1), tracker.Stats()["app-1"].Requests)
	assert.Equal(t, "HTTP/1.1", logline.Proto)
	assert.Equal(t, "http", logline.Scheme)
}

func TestMiddleware_LoggingMiddlewareQuietByDefault(t *testing.T) {
	out := &strings.Builder{}
	tracker := metrics.New()
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		LoggingRequestContext(r).AppID = "app-1"
	})
	middleware := WithLoggingMiddleware(slog.New(slog.NewJSONHandler(out, nil)), tracker, 80, 443, handler)

	middleware.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest("GET", "http://app.example.com/", nil))

	assert.Empty(t, out.String())
	assert.Equal(t, uint64(1), tracker.Stats()["app-1"].Requests)
}

func TestMiddleware_LoggingMiddlewareRecordsFirstFinalStatus(t *testing.T) {
	testCases := []struct {
		name     string
		respond  func(w http.ResponseWriter)
		expected int
	}{
		{"default without writes", func(w http.ResponseWriter) {}, http.StatusOK},
		{"explicit status", func(w http.ResponseWriter) { w.WriteHeader(http.StatusNotFound) }, http.StatusNotFound},
		{"later status ignored", func(w http.ResponseWriter) {
			w.WriteHeader(http.StatusPartialContent)
			w.WriteHeader(http.StatusInternalServerError)
		}, http.StatusPartialContent},
		{"implicit status on write", func(w http.ResponseWriter) {
			w.Write([]byte("x"))
			w.WriteHeader(http.StatusInternalServerError)
		}, http.StatusOK},
		{"implicit status on flush", func(w http.ResponseWriter) {
			w.(http.Flusher).Flush()
			w.WriteHeader(http.StatusInternalServerError)
		}, http.StatusOK},
		{"informational status is not final", func(w http.ResponseWriter) {
			w.WriteHeader(http.StatusEarlyHints)
			w.WriteHeader(http.StatusNoContent)
		}, http.StatusNoContent},
		{"switching protocols is final", func(w http.ResponseWriter) {
			w.WriteHeader(http.StatusSwitchingProtocols)
			w.WriteHeader(http.StatusInternalServerError)
		}, http.StatusSwitchingProtocols},
	}

	for _, tc := range testCases {
		t.Run(tc.name, func(t *testing.T) {
			writer := newLoggerResponseWriter(httptest.NewRecorder())
			tc.respond(writer)
			assert.Equal(t, tc.expected, writer.statusCode)
		})
	}
}

func TestMiddleware_LoggingMiddlewareLogsResponseSendError(t *testing.T) {
	out := &strings.Builder{}
	logger := slog.New(slog.NewJSONHandler(out, &slog.HandlerOptions{Level: slog.LevelDebug}))
	middleware := WithLoggingMiddleware(logger, nil, 80, 443, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		LoggingRequestContext(r).ResponseSendError = "downstream_write"
	}))

	middleware.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, "http://app.example.com/", nil))

	assert.Contains(t, out.String(), `"resp_send_error":"downstream_write"`)
}
