package server

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/stretchr/testify/assert"

	"github.com/fastploy/fastploy/proxy/internal/config"
)

func testService(id, host, pathPrefix string) *Service {
	return &Service{route: config.Route{ID: id, Host: host, PathPrefix: config.NormalizePathPrefix(pathPrefix)}}
}

func TestServiceMap_ServiceForHost(t *testing.T) {
	sm := NewServiceMap()
	sm.Set(testService("1", "example.com", ""))
	sm.Set(testService("2", "app.example.com", ""))
	sm.Set(testService("3", "api.example.com", ""))
	sm.Set(testService("4", "*.example.com", ""))

	assert.Equal(t, "1", sm.ServiceForHost("example.com").route.ID)
	assert.Equal(t, "2", sm.ServiceForHost("app.example.com").route.ID)
	assert.Equal(t, "3", sm.ServiceForHost("api.example.com").route.ID)
	assert.Equal(t, "4", sm.ServiceForHost("anything.example.com").route.ID)

	// A wildcard covers one label, and no route catches every other host.
	assert.Nil(t, sm.ServiceForHost("extra.level.example.com"))
	assert.Nil(t, sm.ServiceForHost("other.com"))
}

func TestServiceMap_ServiceForRequest(t *testing.T) {
	sm := NewServiceMap()
	sm.Set(testService("1", "example.com", ""))
	sm.Set(testService("2", "example.com", "/api"))
	sm.Set(testService("3", "example.com", "/api/special"))
	sm.Set(testService("4", "other.example.com", "/api"))
	sm.Set(testService("5", "*.example.com", "/api"))

	checkService := func(expected string, url string) {
		t.Helper()
		service, _ := sm.ServiceForRequest(httptest.NewRequest(http.MethodGet, url, nil))
		if expected == "" {
			assert.Nil(t, service, url)
			return
		}
		assert.Equal(t, expected, service.route.ID, url)
	}

	checkService("1", "http://example.com/")
	checkService("1", "http://EXAMPLE.com:8443/random")
	checkService("1", "http://example.com/apiary")
	checkService("2", "http://example.com/api")
	checkService("3", "http://example.com/api/special")
	checkService("4", "http://other.example.com/api/test")
	checkService("5", "http://second.example.com/api/test")
	checkService("", "http://second.example.com/non-api/test")

	checkService("2", "http://example.com//api/test")
	checkService("2", "http://example.com/./api/test")
	checkService("2", "http://example.com/other/../api/test")
	checkService("2", "http://example.com/other/%2e%2e/api/test")
	checkService("2", "http://example.com/api%2Ftest")
	checkService("3", "http://example.com/api//special")
	checkService("1", "http://example.com/api/../test")
	checkService("1", "http://example.com/api/%2E%2E")
	checkService("3", "http://example.com/api/special/../special/test")
	checkService("2", "http://example.com/api/special/..")
	checkService("4", "http://other.example.com//api/test")
	checkService("4", "http://other.example.com/x/../api/test")
	checkService("5", "http://second.example.com/x/../api/test")
	checkService("", "http://second.example.com/api/../test")
}

func TestCleanRequestPath(t *testing.T) {
	tests := map[string]string{
		"/":           "/",
		"/a/b":        "/a/b",
		"/a/b/":       "/a/b/",
		"//a":         "/a",
		"/a//b":       "/a/b",
		"/a/b//":      "/a/b/",
		"/./a":        "/a",
		"/a/./b":      "/a/b",
		"/a/../b":     "/b",
		"/a/b/../":    "/a/",
		"/a/..":       "/",
		"/../a":       "/a",
		"/../../a/..": "/",
		"/a/...":      "/a/...",
		"/a/.b":       "/a/.b",
		"*":           "*",
		"":            "",
	}

	for path, expected := range tests {
		assert.Equal(t, expected, CleanRequestPath(path), path)
	}
}
