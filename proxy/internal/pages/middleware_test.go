package pages

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/stretchr/testify/assert"
)

func TestErrorPageMiddleware(t *testing.T) {
	check := func(handler http.HandlerFunc) (int, string, string) {
		req := httptest.NewRequest("GET", "http://example.com", nil)
		resp := httptest.NewRecorder()

		Middleware(handler).ServeHTTP(resp, req)

		return resp.Result().StatusCode, resp.Header().Get("Content-Type"), resp.Body.String()
	}

	t.Run("when setting a custom error response", func(t *testing.T) {
		status, contentType, body := check(func(w http.ResponseWriter, r *http.Request) {
			SetErrorResponse(w, r, http.StatusNotFound, nil)
		})

		assert.Equal(t, http.StatusNotFound, status)
		assert.Equal(t, "text/html; charset=utf-8", contentType)
		assert.Regexp(t, "Not Found", body)
	})

	t.Run("when including template arguments in a custom error response", func(t *testing.T) {
		status, contentType, body := check(func(w http.ResponseWriter, r *http.Request) {
			SetErrorResponse(w, r, http.StatusServiceUnavailable, struct{ Message string }{"Gone to lunch"})
		})

		assert.Equal(t, http.StatusServiceUnavailable, status)
		assert.Equal(t, "text/html; charset=utf-8", contentType)
		assert.Regexp(t, "Service Temporarily Unavailable", body)
		assert.Regexp(t, "Gone to lunch", body)
	})

	t.Run("when trying to set an error that we don't have a template for", func(t *testing.T) {
		status, contentType, body := check(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Retry-After", "1")
			SetErrorResponse(w, r, http.StatusTooManyRequests, nil)
		})

		assert.Equal(t, http.StatusTooManyRequests, status)
		assert.Equal(t, "text/html; charset=utf-8", contentType)
		assert.Regexp(t, "429 Too Many Requests", body)
	})

	t.Run("when the backend returns an error normally", func(t *testing.T) {
		status, _, body := check(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(http.StatusNotFound)
			w.Write([]byte("Not found from the app"))
		})

		assert.Equal(t, http.StatusNotFound, status)
		assert.Equal(t, "Not found from the app", body)
	})

	t.Run("without the middleware", func(t *testing.T) {
		resp := httptest.NewRecorder()
		SetErrorResponse(resp, httptest.NewRequest("GET", "/", nil), http.StatusForbidden, nil)

		assert.Equal(t, http.StatusForbidden, resp.Code)
	})
}
