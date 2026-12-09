package proxy

import (
	"net/http"
	"net/http/httptest"
	"testing"
)

type recorded struct {
	Code int
	Body string
}

func httpGet(t *testing.T, handler http.Handler, path string) recorded {
	t.Helper()
	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "http://agent"+path, nil))
	return recorded{Code: recorder.Code, Body: recorder.Body.String()}
}
