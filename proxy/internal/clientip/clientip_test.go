package clientip

import (
	"net/http"
	"net/http/httptest"
	"net/netip"
	"testing"

	"github.com/stretchr/testify/assert"
)

var cloudflare = []netip.Prefix{netip.MustParsePrefix("173.245.48.0/20"), netip.MustParsePrefix("2400:cb00::/32")}

// serve runs a request from remote through the middleware and returns what the handler saw.
func serve(trust *Trust, remote string, headers map[string]string) (*http.Request, Source) {
	req := httptest.NewRequest(http.MethodGet, "https://app.example.com/", nil)
	req.RemoteAddr = remote
	for name, value := range headers {
		req.Header.Set(name, value)
	}
	var seen *http.Request
	Middleware(trust, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { seen = r })).
		ServeHTTP(httptest.NewRecorder(), req)
	return seen, SourceOf(seen)
}

func TestDirectRequestLosesForwardedAndCloudflareHeaders(t *testing.T) {
	req, source := serve(NewTrust(cloudflare), "198.51.100.9:5000", map[string]string{
		"X-Forwarded-For":   "203.0.113.7",
		"X-Forwarded-Proto": "https",
		"X-Forwarded-Host":  "evil.example.com",
		"Forwarded":         "for=203.0.113.7",
		"X-Real-Ip":         "203.0.113.7",
		"True-Client-Ip":    "203.0.113.7",
		"Cf-Connecting-Ip":  "203.0.113.7",
		"Cf-Ipcountry":      "US",
		"Cf-Visitor":        `{"scheme":"https"}`,
		"Cf-Ray":            "abc",
		"X-Custom":          "kept",
	})

	for _, name := range []string{"X-Forwarded-For", "X-Forwarded-Proto", "X-Forwarded-Host", "Forwarded", "X-Real-Ip",
		"True-Client-Ip", "Cf-Connecting-Ip", "Cf-Ipcountry", "Cf-Visitor", "Cf-Ray"} {
		assert.Empty(t, req.Header.Get(name), name)
	}
	assert.Equal(t, "kept", req.Header.Get("X-Custom"))
	assert.False(t, source.FromCloudflare)
	assert.Equal(t, netip.MustParseAddr("198.51.100.9"), source.Addr)

	// A route Cloudflare proxies has no visitor for it; any other route judges the connection's address.
	_, ok := Visitor(req, true)
	assert.False(t, ok)
	addr, ok := Visitor(req, false)
	assert.True(t, ok)
	assert.Equal(t, "198.51.100.9", addr.String())
}

func TestCloudflareRequestKeepsHeadersAndNamesTheRightmostVisitor(t *testing.T) {
	req, source := serve(NewTrust(cloudflare), "173.245.48.10:443", map[string]string{
		"X-Forwarded-For":  "10.0.0.1, 203.0.113.7",
		"Cf-Connecting-Ip": "203.0.113.7",
		"Cf-Ipcountry":     "DE",
	})

	assert.True(t, source.FromCloudflare)
	assert.Equal(t, "10.0.0.1, 203.0.113.7", req.Header.Get("X-Forwarded-For"))
	assert.Equal(t, "DE", req.Header.Get("Cf-Ipcountry"))

	addr, ok := Visitor(req, true)
	assert.True(t, ok)
	assert.Equal(t, "203.0.113.7", addr.String(), "the visitor's own spoofed entry sits to the left")

	// A route Cloudflare does not proxy still judges the connection.
	addr, _ = Visitor(req, false)
	assert.Equal(t, "173.245.48.10", addr.String())
}

func TestCloudflareOverIPv6AndMappedAddresses(t *testing.T) {
	_, source := serve(NewTrust(cloudflare), "[2400:cb00::1]:443", map[string]string{"X-Forwarded-For": "2001:db8::7"})
	assert.True(t, source.FromCloudflare)
	assert.Equal(t, "2001:db8::7", source.CloudflareVisitor.String())

	_, source = serve(NewTrust(cloudflare), "[::ffff:173.245.48.10]:443", map[string]string{"X-Forwarded-For": "::ffff:203.0.113.7"})
	assert.True(t, source.FromCloudflare)
	assert.Equal(t, "203.0.113.7", source.CloudflareVisitor.String())
}

func TestCloudflareRequestWithoutForwardedForHasNoVisitor(t *testing.T) {
	req, _ := serve(NewTrust(cloudflare), "173.245.48.10:443", map[string]string{"X-Forwarded-For": "not an address"})
	_, ok := Visitor(req, true)
	assert.False(t, ok)
}

func TestRangeUpdateAppliesAtOnce(t *testing.T) {
	trust := NewTrust(cloudflare)
	_, source := serve(trust, "198.51.100.9:5000", nil)
	assert.False(t, source.FromCloudflare)

	trust.Set([]netip.Prefix{netip.MustParsePrefix("198.51.100.0/24")})
	_, source = serve(trust, "198.51.100.9:5000", nil)
	assert.True(t, source.FromCloudflare)

	_, source = serve(trust, "173.245.48.10:443", nil)
	assert.False(t, source.FromCloudflare)
}

func TestSourceOfWithoutMiddleware(t *testing.T) {
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	assert.Equal(t, "192.0.2.1", SourceOf(req).Addr.String())
	assert.False(t, SourceOf(req).FromCloudflare)
}
