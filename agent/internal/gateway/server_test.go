package gateway

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestPublicProxyStripsInternalGatewayHeader(t *testing.T) {
	var received string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		received = r.Header.Get(gatewayKeyHeader)
		w.WriteHeader(http.StatusNoContent)
	}))
	defer upstream.Close()

	server := newTestServer(t, Config{AppUpstreamURL: upstream.URL, GatewayKey: strings.Repeat("g", 32)})
	req := httptest.NewRequest(http.MethodGet, "/settings", nil)
	req.Header.Set(gatewayKeyHeader, "attacker-value")
	res := httptest.NewRecorder()
	server.PublicHandler().ServeHTTP(res, req)

	if res.Code != http.StatusNoContent {
		t.Fatalf("expected 204, got %d", res.Code)
	}
	if received != "" {
		t.Fatalf("internal header reached app upstream: %q", received)
	}
}

// Protocol 1's endpoints on agents.<platform domain> reach the API under /api/agent, with the target as the Agent
// sent it, so the API checks the signature over the same bytes; every other path goes on unchanged.
func TestPublicProxySendsProtocolOneToTheAPIsMount(t *testing.T) {
	var received []string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		received = append(received, r.Method+" "+r.RequestURI)
		w.WriteHeader(http.StatusNoContent)
	}))
	defer upstream.Close()
	server := newTestServer(t, Config{AppUpstreamURL: upstream.URL, GatewayKey: strings.Repeat("g", 32)})
	for _, target := range []string{"/v1/work", "/v1/artifacts/country-ranges.ab?x=1", "/v1/x/../work", "/v1/%77ork",
		"/api/v1/projects", "/v1"} {
		req := httptest.NewRequest(http.MethodGet, target, nil)
		server.PublicHandler().ServeHTTP(httptest.NewRecorder(), req)
	}
	want := []string{"GET /api/agent/v1/work", "GET /api/agent/v1/artifacts/country-ranges.ab?x=1",
		"GET /api/agent/v1/x/../work", "GET /api/agent/v1/%77ork", "GET /api/v1/projects", "GET /v1"}
	if strings.Join(received, "\n") != strings.Join(want, "\n") {
		t.Fatalf("the API received\n%s", strings.Join(received, "\n"))
	}
}

// With the agents host configured, only requests to it (or to a loopback address, a development Agent's) reach the
// API's protocol 1 mount, install.sh included; the dashboard's origin, which shares the listener, keeps its own /v1
// paths. A path that cleans to /internal never leaves the gateway, in any spelling.
func TestPublicProxySendsOnlyTheAgentsHostToTheMount(t *testing.T) {
	var received []string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		received = append(received, r.Host+" "+r.RequestURI)
		w.WriteHeader(http.StatusNoContent)
	}))
	defer upstream.Close()
	server := newTestServer(t, Config{AppUpstreamURL: upstream.URL, GatewayKey: strings.Repeat("g", 32),
		AgentsHost: "agents.fastploy.test"})
	for _, check := range []struct{ host, target string }{
		{"agents.fastploy.test", "/v1/work"},
		{"AGENTS.fastploy.test:443", "/v1/results"},
		{"127.0.0.1:3850", "/v1/work"},
		{"[::1]:3850", "/v1/work"},
		{"app.fastploy.test", "/v1/work"},
		{"agents.fastploy.test.evil.test", "/v1/work"},
		{"agents.fastploy.test", "/install.sh"},
		{"app.fastploy.test", "/install.sh"},
		{"agents.fastploy.test", "/install.sh?x=1"},
		{"agents.fastploy.test", "/install%2Esh"},
	} {
		req := httptest.NewRequest(http.MethodGet, check.target, nil)
		req.Host = check.host
		server.PublicHandler().ServeHTTP(httptest.NewRecorder(), req)
	}
	for _, target := range []string{"/v1/../../internal/x", "/v1/../internal/agent/v1/sessions", "//internal/x"} {
		req := httptest.NewRequest(http.MethodPost, "/", nil)
		req.URL.Path, req.RequestURI, req.Host = target, target, "agents.fastploy.test"
		res := httptest.NewRecorder()
		server.PublicHandler().ServeHTTP(res, req)
		if res.Code != http.StatusNotFound {
			t.Errorf("%s answered %d", target, res.Code)
		}
	}
	want := []string{"agents.fastploy.test /api/agent/v1/work", "AGENTS.fastploy.test:443 /api/agent/v1/results",
		"127.0.0.1:3850 /api/agent/v1/work", "[::1]:3850 /api/agent/v1/work", "app.fastploy.test /v1/work",
		"agents.fastploy.test.evil.test /v1/work", "agents.fastploy.test /api/agent/install.sh",
		"app.fastploy.test /install.sh", "agents.fastploy.test /api/agent/install.sh?x=1",
		"agents.fastploy.test /install%2Esh"}
	if strings.Join(received, "\n") != strings.Join(want, "\n") {
		t.Fatalf("the API received\n%s", strings.Join(received, "\n"))
	}
}

func TestPublicProxyPreservesCachingAndPreventsHTMLTransformation(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "private, no-cache, no-store, max-age=0, must-revalidate")
		w.Header().Set("Content-Type", "text/html")
		_, _ = w.Write([]byte("<p>operator@example.test</p>"))
	}))
	defer upstream.Close()
	server := newTestServer(t, Config{AppUpstreamURL: upstream.URL, GatewayKey: strings.Repeat("g", 32)})
	response := httptest.NewRecorder()
	server.PublicHandler().ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/", nil))
	values := response.Header().Values("Cache-Control")
	if len(values) != 2 || values[0] != "private, no-cache, no-store, max-age=0, must-revalidate" || values[1] != "no-transform" {
		t.Fatalf("unexpected cache policy: %v", values)
	}
	if response.Body.String() != "<p>operator@example.test</p>" {
		t.Fatal("proxy changed HTML")
	}
}

func TestPublicProxyLetsCloudflareCompressWhatIsNotAPage(t *testing.T) {
	const cache = "public, max-age=31536000, immutable"
	for _, contentType := range []string{"text/javascript; charset=utf-8", "text/css", "application/json"} {
		upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Cache-Control", cache)
			w.Header().Set("Content-Type", contentType)
		}))
		defer upstream.Close()
		server := newTestServer(t, Config{AppUpstreamURL: upstream.URL, GatewayKey: strings.Repeat("g", 32)})
		response := httptest.NewRecorder()
		server.PublicHandler().ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/assets/index.js", nil))
		if values := response.Header().Values("Cache-Control"); len(values) != 1 || values[0] != cache {
			t.Errorf("%s answered with the cache policy %v", contentType, values)
		}
	}
}

func TestInternalProxyRejectsMissingOrWrongGatewayKey(t *testing.T) {
	server := newTestServer(t, Config{AppUpstreamURL: "http://127.0.0.1:1", GatewayKey: strings.Repeat("g", 32)})
	for _, authorization := range []string{"", "Bearer wrong"} {
		req := httptest.NewRequest(http.MethodGet, "/sessions", nil)
		if authorization != "" {
			req.Header.Set("Authorization", authorization)
		}
		res := httptest.NewRecorder()
		server.InternalHandler().ServeHTTP(res, req)
		if res.Code != http.StatusUnauthorized {
			t.Fatalf("authorization %q: expected 401, got %d", authorization, res.Code)
		}
	}
}

func TestGatewayServersUseBoundedTimeouts(t *testing.T) {
	config := Config{AppUpstreamURL: "http://127.0.0.1:1", GatewayKey: strings.Repeat("g", 32)}.withDefaults()
	if config.AuthorizationTimeout > 3*time.Second {
		t.Fatalf("authorization timeout too large: %s", config.AuthorizationTimeout)
	}
}

func newTestServer(t *testing.T, config Config) *Server {
	t.Helper()
	server, err := New(config)
	if err != nil {
		t.Fatal(err)
	}
	return server
}

func TestAgentProxyRejectsEveryRedirectAndPreservesNormalResponses(t *testing.T) {
	proxy := agentProxy(agentAddress, http.DefaultTransport, "unavailable")
	for _, location := range []string{"/server/other/agent/v1/work", "http://gateway/server/other", "https://attacker.test"} {
		for code := 300; code < 400; code++ {
			response := &http.Response{StatusCode: code, Header: http.Header{"Location": []string{location}}}
			if proxy.ModifyResponse(response) == nil {
				t.Fatalf("allowed %d redirect to %s", code, location)
			}
		}
	}
	for _, code := range []int{101, 200, 201, 204, 400, 404, 500} {
		if err := proxy.ModifyResponse(&http.Response{StatusCode: code}); err != nil {
			t.Fatalf("blocked normal status %d: %v", code, err)
		}
	}
}
