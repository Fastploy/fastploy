package server

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"golang.org/x/crypto/bcrypt"

	"github.com/fastploy/fastploy/proxy/internal/config"
)

func basic(username, password string) string {
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	req.SetBasicAuth(username, password)
	return req.Header.Get("Authorization")
}

func TestServer_PasswordProtection(t *testing.T) {
	p := startTestProxy(t)
	_, web := backend(t, "web")
	hash, err := bcrypt.GenerateFromPassword([]byte("s3cret"), bcrypt.MinCost)
	require.NoError(t, err)

	protected := route("web", "app.example.com", web)
	protected.Protection = &config.Protection{Kind: config.ProtectionPassword, Logins: []config.Login{{Username: "team", PasswordHash: string(hash)}}}
	locked := route("locked", "locked.example.com", web)
	locked.Protection = &config.Protection{Kind: config.ProtectionPassword}
	doc := document("r1", protected, locked)
	doc.Certificates = []config.Certificate{p.cert("c1", "*.example.com")}
	p.mustApply(doc)

	resp, _ := p.get("https://app.example.com/")
	assert.Equal(t, http.StatusUnauthorized, resp.StatusCode)
	assert.Equal(t, `Basic realm="Protected", charset="UTF-8"`, resp.Header.Get("WWW-Authenticate"))

	resp, _ = p.get("https://app.example.com/", "Authorization", basic("team", "wrong"))
	assert.Equal(t, http.StatusUnauthorized, resp.StatusCode)
	resp, _ = p.get("https://app.example.com/", "Authorization", basic("other", "s3cret"))
	assert.Equal(t, http.StatusUnauthorized, resp.StatusCode)

	for range 3 {
		resp, body := p.get("https://app.example.com/", "Authorization", basic("team", "s3cret"))
		assert.Equal(t, http.StatusOK, resp.StatusCode)
		assert.True(t, strings.HasPrefix(body, "web"))
	}

	// Plain HTTP only redirects, so the browser never sends the password in clear text.
	resp, _ = p.get("http://app.example.com/")
	assert.Equal(t, http.StatusMovedPermanently, resp.StatusCode)

	// Password protection without a login lets nobody in.
	resp, _ = p.get("https://locked.example.com/", "Authorization", basic("team", "s3cret"))
	assert.Equal(t, http.StatusUnauthorized, resp.StatusCode)

	// A new document without protection opens the App at once.
	doc = document("r2", route("web", "app.example.com", web))
	doc.Certificates = []config.Certificate{p.cert("c1", "*.example.com")}
	p.mustApply(doc)
	resp, _ = p.get("https://app.example.com/")
	assert.Equal(t, http.StatusOK, resp.StatusCode)
}

// controlPlane is a fake verify endpoint: a cookie "good" passes, the hand-off "ok" is swapped for it, and anything
// else is sent to sign in.
type controlPlane struct {
	server   *httptest.Server
	asked    atomic.Int32
	headers  atomic.Pointer[http.Header]
	location atomic.Pointer[string]
}

func newControlPlane(t *testing.T) *controlPlane {
	cp := &controlPlane{}
	cp.server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		cp.asked.Add(1)
		header := r.Header.Clone()
		cp.headers.Store(&header)
		host, uri := r.Header.Get("X-Forwarded-Host"), r.Header.Get("X-Forwarded-Uri")
		switch {
		case cp.location.Load() != nil:
			w.Header().Set("Location", *cp.location.Load())
			w.WriteHeader(http.StatusFound)
		case strings.HasSuffix(uri, "fastploy_token=ok"):
			w.Header().Set("Set-Cookie", "__Host-fastploy-app-web=good; Path=/; Secure; HttpOnly; SameSite=Lax")
			w.Header().Set("Location", "https://"+host+strings.TrimSuffix(strings.TrimSuffix(uri, "fastploy_token=ok"), "?"))
			w.WriteHeader(http.StatusFound)
		case r.Header.Get("Cookie") == "__Host-fastploy-app-web=good":
			w.WriteHeader(http.StatusOK)
		default:
			w.Header().Set("Location", fmt.Sprintf("http://%s/route-auth?app=app-web", r.Host))
			w.WriteHeader(http.StatusFound)
		}
	}))
	t.Cleanup(cp.server.Close)
	return cp
}

func TestServer_TeamLogin(t *testing.T) {
	p := startTestProxy(t)
	_, web := backend(t, "web")
	cp := newControlPlane(t)

	protected := route("web", "app.example.com", web)
	protected.Protection = &config.Protection{Kind: config.ProtectionTeam, VerifyURL: cp.server.URL + "/api/route-auth/verify?app=app-web", Cookie: "__Host-fastploy-app-web"}
	doc := document("r1", protected)
	doc.Certificates = []config.Certificate{p.cert("c1", "*.example.com")}
	p.mustApply(doc)

	// Without a login, to sign in on the control plane; the visitor's own forwarded headers are not passed on.
	resp, _ := p.get("https://app.example.com/orders?page=2", "X-Forwarded-Host", "evil.example.com", "Cookie", "app_session=private")
	assert.Equal(t, http.StatusFound, resp.StatusCode)
	assert.Equal(t, "http://"+strings.TrimPrefix(cp.server.URL, "http://")+"/route-auth?app=app-web", resp.Header.Get("Location"))
	asked := *cp.headers.Load()
	assert.Equal(t, "app.example.com", asked.Get("X-Forwarded-Host"))
	assert.Equal(t, "/orders?page=2", asked.Get("X-Forwarded-Uri"))
	assert.Equal(t, "https", asked.Get("X-Forwarded-Proto"))
	assert.Empty(t, asked.Get("Cookie"), "the App's own cookies never reach the control plane")

	// The hand-off is swapped for the cookie, on the same address without it.
	resp, _ = p.get("https://app.example.com/orders?fastploy_token=ok")
	assert.Equal(t, http.StatusFound, resp.StatusCode)
	assert.Equal(t, "https://app.example.com/orders", resp.Header.Get("Location"))
	assert.Contains(t, resp.Header.Get("Set-Cookie"), "__Host-fastploy-app-web=good")

	// With the cookie, through; only that cookie is sent, and the answer is remembered for a minute.
	before := cp.asked.Load()
	for range 3 {
		resp, body := p.get("https://app.example.com/orders", "Cookie", "app_session=private; __Host-fastploy-app-web=good")
		assert.Equal(t, http.StatusOK, resp.StatusCode)
		assert.True(t, strings.HasPrefix(body, "web"))
	}
	assert.Equal(t, before+1, cp.asked.Load())
	assert.Equal(t, "__Host-fastploy-app-web=good", cp.headers.Load().Get("Cookie"))

	resp, _ = p.get("https://app.example.com/orders", "Cookie", "__Host-fastploy-app-web=forged")
	assert.Equal(t, http.StatusFound, resp.StatusCode)

	// A redirect anywhere else is not passed on: no open redirect.
	evil := "https://evil.example.net/steal"
	cp.location.Store(&evil)
	resp, _ = p.get("https://app.example.com/")
	assert.Equal(t, http.StatusBadGateway, resp.StatusCode)
	assert.Empty(t, resp.Header.Get("Location"))

	// A control plane that does not answer refuses the request instead of letting it through.
	cp.server.Close()
	resp, _ = p.get("https://app.example.com/")
	assert.Equal(t, http.StatusBadGateway, resp.StatusCode)
}

func TestServer_BlockingBeforeRouting(t *testing.T) {
	p := startTestProxy(t)
	_, web := backend(t, "web")
	doc := document("r1", route("web", "app.example.com", web))
	doc.Certificates = []config.Certificate{p.cert("c1", "*.example.com")}
	doc.TrustedProxies.Cloudflare = []string{"127.0.0.0/8"}
	doc.Blocking = config.Blocking{Countries: []string{"kp"}, Addresses: []string{"198.51.100.0/24"}}
	p.mustApply(doc)

	resp, _ := p.get("https://app.example.com/", "Cf-Ipcountry", "KP")
	assert.Equal(t, http.StatusForbidden, resp.StatusCode, "a blocked country")
	resp, _ = p.get("https://app.example.com/", "Cf-Connecting-Ip", "198.51.100.23")
	assert.Equal(t, http.StatusForbidden, resp.StatusCode, "a visitor inside a blocked range")
	resp, _ = p.get("https://nothing.example.com/", "Cf-Ipcountry", "KP")
	assert.Equal(t, http.StatusForbidden, resp.StatusCode, "before any route")
	resp, _ = p.get("https://app.example.com/", "Cf-Ipcountry", "DE", "Cf-Connecting-Ip", "203.0.113.1")
	assert.Equal(t, http.StatusOK, resp.StatusCode)
	assert.Contains(t, p.metricsBody(t, "/metrics"), "fastploy_proxy_http_blocked_requests_total 3")

	// A direct visitor is the firewall's: a spoofed Cf-Ipcountry is never read.
	doc.TrustedProxies.Cloudflare = []string{"173.245.48.0/20"}
	doc.Revision = "r2"
	p.mustApply(doc)
	resp, _ = p.get("https://app.example.com/", "Cf-Ipcountry", "KP", "Cf-Connecting-Ip", "198.51.100.23")
	assert.Equal(t, http.StatusOK, resp.StatusCode)

	// An address no longer blocked leaves with the next revision.
	doc.TrustedProxies.Cloudflare = []string{"127.0.0.0/8"}
	doc.Blocking.Addresses = nil
	doc.Revision = "r3"
	p.mustApply(doc)
	resp, _ = p.get("https://app.example.com/", "Cf-Connecting-Ip", "198.51.100.23")
	assert.Equal(t, http.StatusOK, resp.StatusCode)
}
