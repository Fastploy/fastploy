package server

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"

	"github.com/fastploy/fastploy/proxy/internal/pages"
)

func TestResponseBufferMiddleware(t *testing.T) {
	sendRequest := func(requestBody, responseBody string) *httptest.ResponseRecorder {
		middleware := WithResponseBufferMiddleware(4, 8, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Write([]byte(responseBody))
		}))

		req := httptest.NewRequest("POST", "http://app.example.com/somepath", strings.NewReader(requestBody))
		rec := httptest.NewRecorder()

		middleware.ServeHTTP(rec, req)
		return rec
	}

	t.Run("success", func(t *testing.T) {
		w := sendRequest("hello", "ok")

		assert.Equal(t, http.StatusOK, w.Result().StatusCode)
		assert.Equal(t, "ok", w.Body.String())
	})

	t.Run("response body too large", func(t *testing.T) {
		w := sendRequest("hello", "this response body is much too large")

		assert.Equal(t, http.StatusInternalServerError, w.Result().StatusCode)
	})
}

func TestResponseBufferMiddleware_BufferedResponsesIgnoreFlushes(t *testing.T) {
	req := httptest.NewRequest(http.MethodGet, "http://app.example.com/somepath", nil)
	rec := httptest.NewRecorder()

	middleware := WithResponseBufferMiddleware(1024, 1024, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "http://example.com", http.StatusFound)

		w.(http.Flusher).Flush()

		assert.False(t, rec.Flushed)
	}))

	middleware.ServeHTTP(rec, req)

	assert.Equal(t, http.StatusFound, rec.Result().StatusCode)
	assert.Contains(t, rec.Body.String(), "http://example.com")
}

func TestResponseBufferMiddleware_StreamingResponsesBypassBuffer(t *testing.T) {
	testCases := []struct {
		name         string
		setupHeaders func(http.Header)
		shouldBypass bool
		description  string
	}{
		{
			name: "text/event-stream bypasses buffer",
			setupHeaders: func(h http.Header) {
				h.Set("Content-Type", "text/event-stream")
			},
			shouldBypass: true,
			description:  "Server-Sent Events should bypass buffering",
		},
		{
			name: "text/event-stream with charset bypasses buffer",
			setupHeaders: func(h http.Header) {
				h.Set("Content-Type", "text/event-stream; charset=utf-8")
			},
			shouldBypass: true,
			description:  "Server-Sent Events with charset should bypass buffering",
		},
		{
			name: "chunked transfer encoding bypasses buffer",
			setupHeaders: func(h http.Header) {
				h.Set("Transfer-Encoding", "chunked")
				h.Set("Content-Type", "text/plain")
			},
			shouldBypass: true,
			description:  "Chunked encoding indicates streaming and should bypass buffering",
		},
		{
			name: "chunked with text/event-stream bypasses buffer",
			setupHeaders: func(h http.Header) {
				h.Set("Transfer-Encoding", "chunked")
				h.Set("Content-Type", "text/event-stream")
			},
			shouldBypass: true,
			description:  "Both chunked and SSE should bypass buffering",
		},
		{
			name: "MessageBus long-polling with chunked bypasses buffer",
			setupHeaders: func(h http.Header) {
				h.Set("Transfer-Encoding", "chunked")
				h.Set("Content-Type", "text/plain")
			},
			shouldBypass: true,
			description:  "MessageBus-style long polling with chunked encoding should bypass buffering",
		},
		{
			name: "streaming JSON with chunked bypasses buffer",
			setupHeaders: func(h http.Header) {
				h.Set("Transfer-Encoding", "chunked")
				h.Set("Content-Type", "application/json")
			},
			shouldBypass: true,
			description:  "Streaming JSON responses with chunked encoding should bypass buffering",
		},
		{
			name: "regular response is buffered",
			setupHeaders: func(h http.Header) {
				h.Set("Content-Type", "text/plain")
				h.Set("Content-Length", "100")
			},
			shouldBypass: false,
			description:  "Regular responses with Content-Length should be buffered",
		},
		{
			name: "regular JSON response is buffered",
			setupHeaders: func(h http.Header) {
				h.Set("Content-Type", "application/json")
				h.Set("Content-Length", "50")
			},
			shouldBypass: false,
			description:  "Regular JSON responses with Content-Length should be buffered",
		},
	}

	for _, tc := range testCases {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodGet, "http://app.example.com/somepath", nil)
			rec := httptest.NewRecorder()

			middleware := WithResponseBufferMiddleware(1024, 1024, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				tc.setupHeaders(w.Header())
				w.WriteHeader(http.StatusOK)

				w.Write([]byte("test data"))

				// A flush reaches the client only when the buffer is bypassed.
				w.(http.Flusher).Flush()

				assert.Equal(t, tc.shouldBypass, rec.Flushed, tc.description)
			}))

			middleware.ServeHTTP(rec, req)

			assert.Equal(t, http.StatusOK, rec.Result().StatusCode)
			assert.Contains(t, rec.Body.String(), "test data")
		})
	}
}

func TestBufferedResponseWriter_ShouldSwitchToUnbuffered(t *testing.T) {
	testCases := []struct {
		name         string
		setupHeaders func(http.Header)
		expected     bool
		description  string
	}{
		{
			name: "text/event-stream should switch",
			setupHeaders: func(h http.Header) {
				h.Set("Content-Type", "text/event-stream")
			},
			expected:    true,
			description: "Server-Sent Events should switch to unbuffered",
		},
		{
			name: "text/event-stream with charset should switch",
			setupHeaders: func(h http.Header) {
				h.Set("Content-Type", "text/event-stream; charset=utf-8")
			},
			expected:    true,
			description: "Server-Sent Events with charset should switch to unbuffered",
		},
		{
			name: "chunked transfer encoding should switch",
			setupHeaders: func(h http.Header) {
				h.Set("Transfer-Encoding", "chunked")
			},
			expected:    true,
			description: "Chunked transfer encoding should switch to unbuffered",
		},
		{
			name: "chunked with any content type should switch",
			setupHeaders: func(h http.Header) {
				h.Set("Transfer-Encoding", "chunked")
				h.Set("Content-Type", "application/json")
			},
			expected:    true,
			description: "Chunked encoding should switch regardless of content type",
		},
		{
			name: "regular content should not switch",
			setupHeaders: func(h http.Header) {
				h.Set("Content-Type", "text/plain")
			},
			expected:    false,
			description: "Regular content without streaming indicators should not switch",
		},
		{
			name: "empty headers should not switch",
			setupHeaders: func(h http.Header) {
			},
			expected:    false,
			description: "Empty headers should not switch to unbuffered",
		},
	}

	for _, tc := range testCases {
		t.Run(tc.name, func(t *testing.T) {
			rec := httptest.NewRecorder()
			writer := &bufferedResponseWriter{
				ResponseWriter: rec,
				statusCode:     http.StatusOK,
			}

			tc.setupHeaders(writer.Header())

			result := writer.ShouldSwitchToUnbuffered()
			assert.Equal(t, tc.expected, result, tc.description)
		})
	}
}

func TestResponseBufferMiddleware_SendFailures(t *testing.T) {
	respond := func(status int) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(status)
			w.Write([]byte("body"))
		}
	}
	testCases := []struct {
		name       string
		writeError error
		shortWrite bool
		handler    http.HandlerFunc
		statuses   []int
		sendError  string
	}{
		{name: "successful send", handler: respond(http.StatusOK), statuses: []int{http.StatusOK}},
		{name: "failure after commit appends no error page", writeError: errors.New("broken pipe"),
			handler: respond(http.StatusPartialContent), statuses: []int{http.StatusPartialContent}, sendError: "downstream_write"},
		{name: "short write is a failure towards the visitor", shortWrite: true,
			handler: respond(http.StatusOK), statuses: []int{http.StatusOK}, sendError: "downstream_write"},
		{name: "read failure before commit renders an error page", handler: func(w http.ResponseWriter, r *http.Request) {
			w.Write([]byte("larger than the memory buffer"))
			w.(*bufferedResponseWriter).buffer.diskBuffer.Close()
		}, statuses: []int{http.StatusInternalServerError}, sendError: ""},
		{name: "overflow renders an error page", handler: func(w http.ResponseWriter, r *http.Request) {
			w.Write([]byte(strings.Repeat("x", 100)))
		}, statuses: []int{http.StatusInternalServerError}},
	}

	for _, tc := range testCases {
		t.Run(tc.name, func(t *testing.T) {
			// Nothing of a body that spilled to disk is in memory, so its read fails before anything is sent.
			maxMemBytes := int64(0)
			if tc.sendError != "" || tc.writeError != nil {
				maxMemBytes = 1024
			}
			loggingContext := &loggingRequestContext{}
			req := httptest.NewRequest(http.MethodGet, "http://app.example.com/asset", nil)
			req = req.WithContext(context.WithValue(req.Context(), contextKeyRequestContext, loggingContext))
			downstream := &recordingResponseWriter{header: http.Header{}, writeError: tc.writeError, shortWrite: tc.shortWrite}

			pages.Middleware(WithResponseBufferMiddleware(maxMemBytes, 64, tc.handler)).ServeHTTP(downstream, req)

			assert.Equal(t, tc.statuses, downstream.statuses)
			assert.Equal(t, tc.sendError, loggingContext.ResponseSendError)
		})
	}
}

func TestResponseBufferMiddleware_ReadFailureAfterCommitAbortsResponse(t *testing.T) {
	handler := WithResponseBufferMiddleware(4, 0, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Has("length") {
			w.Header().Set("Content-Length", "16")
		}
		w.WriteHeader(http.StatusOK)
		w.Write([]byte("0123456789abcdef"))
		w.(*bufferedResponseWriter).buffer.diskBuffer.Close()
	}))

	http1 := httptest.NewServer(handler)
	t.Cleanup(http1.Close)
	http2 := httptest.NewUnstartedServer(handler)
	http2.EnableHTTP2 = true
	http2.StartTLS()
	t.Cleanup(http2.Close)

	for _, server := range []*httptest.Server{http1, http2} {
		for _, query := range []string{"", "?length"} {
			resp, err := server.Client().Get(server.URL + "/" + query)
			if err == nil {
				var body []byte
				body, err = io.ReadAll(resp.Body)
				resp.Body.Close()
				assert.NotContains(t, string(body), http.StatusText(http.StatusInternalServerError))
			}
			assert.Error(t, err, "%s%s: a truncated response must not look complete", server.URL, query)
		}
	}
}

func TestResponseBufferMiddleware_InformationalResponses(t *testing.T) {
	serve := func(handler func(w http.ResponseWriter, downstream *recordingResponseWriter)) *recordingResponseWriter {
		downstream := &recordingResponseWriter{header: http.Header{}}
		req := httptest.NewRequest(http.MethodGet, "http://app.example.com/", nil)
		WithResponseBufferMiddleware(1024, 1024, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			handler(w, downstream)
		})).ServeHTTP(downstream, req)
		return downstream
	}

	t.Run("sent ahead of the buffered final response", func(t *testing.T) {
		downstream := serve(func(w http.ResponseWriter, downstream *recordingResponseWriter) {
			w.WriteHeader(http.StatusEarlyHints)
			assert.Equal(t, []int{http.StatusEarlyHints}, downstream.statuses, "waited for the buffer")
			w.WriteHeader(http.StatusUnprocessableEntity)
			w.Write([]byte("invalid"))
		})

		assert.Equal(t, []int{http.StatusEarlyHints, http.StatusUnprocessableEntity}, downstream.statuses)
		assert.Equal(t, "invalid", downstream.body.String())
	})

	t.Run("a stream still bypasses the buffer", func(t *testing.T) {
		downstream := serve(func(w http.ResponseWriter, downstream *recordingResponseWriter) {
			w.WriteHeader(http.StatusEarlyHints)
			w.Header().Set("Content-Type", "text/event-stream")
			w.WriteHeader(http.StatusOK)
			w.Write([]byte("data: hello\n\n"))
			assert.Equal(t, "data: hello\n\n", downstream.body.String(), "buffered")
		})

		assert.Equal(t, []int{http.StatusEarlyHints, http.StatusOK}, downstream.statuses)
	})

	t.Run("ignored after the final status", func(t *testing.T) {
		downstream := serve(func(w http.ResponseWriter, _ *recordingResponseWriter) {
			w.WriteHeader(http.StatusCreated)
			w.WriteHeader(http.StatusEarlyHints)
			w.Write([]byte("created"))
		})

		assert.Equal(t, []int{http.StatusCreated}, downstream.statuses)
	})
}

type recordingResponseWriter struct {
	header     http.Header
	statuses   []int
	body       strings.Builder
	writeError error
	shortWrite bool
}

func (w *recordingResponseWriter) Header() http.Header { return w.header }

func (w *recordingResponseWriter) WriteHeader(statusCode int) {
	w.statuses = append(w.statuses, statusCode)
}

func (w *recordingResponseWriter) Write(data []byte) (int, error) {
	if w.writeError != nil {
		return 0, w.writeError
	}
	if w.shortWrite {
		data = data[:len(data)/2]
	}
	return w.body.Write(data)
}
