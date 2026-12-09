package middleware

import (
	"crypto/tls"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/fastploy/fastploy/proxy/internal/clientip"
	"github.com/fastploy/fastploy/proxy/internal/config"
	"github.com/fastploy/fastploy/proxy/internal/pages"
)

var cloudflare = clientip.NewTrust([]netip.Prefix{netip.MustParsePrefix("173.245.48.0/20")})

// request is a request from remote, through the clientip and error page middlewares, to handler.
func request(handler http.Handler, remote string, headers map[string]string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(http.MethodGet, "http://app.example.com/", nil)
	req.RemoteAddr = remote
	for name, value := range headers {
		req.Header.Set(name, value)
	}
	w := httptest.NewRecorder()
	clientip.Middleware(cloudflare, pages.Middleware(handler)).ServeHTTP(w, req)
	return w
}

var ok = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.Write([]byte("ok")) })

func TestNoRulesNoTraffic(t *testing.T) {
	assert.Nil(t, NewTraffic(config.TrafficRules{}, false))
	var traffic *Traffic
	assert.True(t, traffic.Same(config.TrafficRules{}, true))
	assert.False(t, traffic.Same(config.TrafficRules{SecurityHeaders: true}, true))
	assert.Equal(t, "ok", request(traffic.Headers(traffic.Visitor(ok, nil)), "198.51.100.1:1", nil).Body.String())
}

func TestAllowedAddresses(t *testing.T) {
	var refused []int
	record := func(r *http.Request, status int) { refused = append(refused, status) }
	rules := config.TrafficRules{AllowedAddresses: []string{"198.51.100.0/24", "2001:db8::1"}}

	direct := NewTraffic(rules, false).Visitor(ok, record)
	assert.Equal(t, http.StatusOK, request(direct, "198.51.100.7:1", nil).Code)
	assert.Equal(t, http.StatusOK, request(direct, "[2001:db8::1]:1", nil).Code)
	assert.Equal(t, http.StatusForbidden, request(direct, "203.0.113.7:1", nil).Code)
	// A direct request cannot claim another address with a header.
	assert.Equal(t, http.StatusForbidden, request(direct, "203.0.113.7:1", map[string]string{"X-Forwarded-For": "198.51.100.7"}).Code)

	proxied := NewTraffic(rules, true).Visitor(ok, record)
	// Through Cloudflare, the rightmost forwarded address is the visitor.
	assert.Equal(t, http.StatusOK, request(proxied, "173.245.48.1:1", map[string]string{"X-Forwarded-For": "203.0.113.9, 198.51.100.7"}).Code)
	assert.Equal(t, http.StatusForbidden, request(proxied, "173.245.48.1:1", map[string]string{"X-Forwarded-For": "198.51.100.7, 203.0.113.9"}).Code)
	// Skipping Cloudflare leaves no visitor, which no list allows, even from an allowed address.
	assert.Equal(t, http.StatusForbidden, request(proxied, "198.51.100.7:1", nil).Code)

	assert.Equal(t, []int{403, 403, 403, 403}, refused)
}

func TestRateLimitPerVisitor(t *testing.T) {
	traffic := NewTraffic(config.TrafficRules{Limit: &config.Limit{Average: 1, Period: config.Duration(time.Minute), Burst: 2}}, false)
	limited := traffic.Visitor(ok, nil)

	assert.Equal(t, http.StatusOK, request(limited, "198.51.100.1:1", nil).Code)
	assert.Equal(t, http.StatusOK, request(limited, "198.51.100.1:1", nil).Code)
	w := request(limited, "198.51.100.1:1", nil)
	assert.Equal(t, http.StatusTooManyRequests, w.Code)
	assert.Equal(t, "60", w.Header().Get("Retry-After"))

	// Another visitor has its own bucket.
	assert.Equal(t, http.StatusOK, request(limited, "198.51.100.2:1", nil).Code)
}

func TestRateLimitSharesOneBucketWithoutAVisitor(t *testing.T) {
	limited := NewTraffic(config.TrafficRules{Limit: &config.Limit{Average: 1, Period: config.Duration(time.Minute), Burst: 1}}, true).Visitor(ok, nil)

	assert.Equal(t, http.StatusOK, request(limited, "198.51.100.1:1", nil).Code)
	assert.Equal(t, http.StatusTooManyRequests, request(limited, "198.51.100.2:1", nil).Code)
	// Cloudflare's visitors are counted apart.
	assert.Equal(t, http.StatusOK, request(limited, "173.245.48.1:1", map[string]string{"X-Forwarded-For": "203.0.113.1"}).Code)
}

func TestRateLimiterRefillsAndDelaysShortWaits(t *testing.T) {
	now := time.Unix(0, 0)
	limiter := newRateLimiter(10, time.Second, 1)
	limiter.now = func() time.Time { return now }

	delay, ok := limiter.reserve("a")
	assert.True(t, ok)
	assert.Zero(t, delay)

	// 10 per second: the next token is 100 ms away, more than the 50 ms the limiter waits.
	delay, ok = limiter.reserve("a")
	assert.False(t, ok)
	assert.Equal(t, 100*time.Millisecond, delay)

	// 60 ms later it is 40 ms away, which is served late rather than refused.
	now = now.Add(60 * time.Millisecond)
	delay, ok = limiter.reserve("a")
	assert.True(t, ok)
	assert.InDelta(t, 40*time.Millisecond, delay, float64(time.Millisecond))

	// A full bucket is forgotten at the next sweep.
	now = now.Add(2 * time.Minute)
	limiter.reserve("b")
	assert.NotContains(t, limiter.buckets, "a")
}

func TestInFlightCapPerVisitor(t *testing.T) {
	release := make(chan struct{})
	var started sync.WaitGroup
	started.Add(2)
	slow := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		started.Done()
		<-release
	})
	capped := NewTraffic(config.TrafficRules{Limit: &config.Limit{Average: 1000, Period: config.Duration(time.Second), Burst: 1000, Concurrent: 2}}, false).Visitor(slow, nil)

	var wg sync.WaitGroup
	for range 2 {
		wg.Go(func() { request(capped, "198.51.100.1:1", nil) })
	}
	started.Wait()

	assert.Equal(t, http.StatusTooManyRequests, request(capped, "198.51.100.1:1", nil).Code)
	close(release)
	wg.Wait()

	// Once they end, the visitor may open more.
	traffic := NewTraffic(config.TrafficRules{Limit: &config.Limit{Average: 1000, Period: config.Duration(time.Second), Concurrent: 1}}, false)
	assert.Equal(t, http.StatusOK, request(traffic.Visitor(ok, nil), "198.51.100.1:1", nil).Code)
	assert.Equal(t, http.StatusOK, request(traffic.Visitor(ok, nil), "198.51.100.1:1", nil).Code)
	assert.Empty(t, traffic.inFlight.open)
}

func TestSecurityHeaders(t *testing.T) {
	traffic := NewTraffic(config.TrafficRules{SecurityHeaders: true}, false)
	app := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Frame-Options", "ALLOWALL")
		w.Header().Set("Content-Type", "text/plain")
		w.Write([]byte("ok"))
	})

	req := httptest.NewRequest(http.MethodGet, "https://app.example.com/", nil)
	req.TLS = &tls.ConnectionState{}
	w := httptest.NewRecorder()
	traffic.Headers(app).ServeHTTP(w, req)

	assert.Equal(t, "SAMEORIGIN", w.Header().Get("X-Frame-Options"))
	assert.Equal(t, "nosniff", w.Header().Get("X-Content-Type-Options"))
	assert.Equal(t, "strict-origin-when-cross-origin", w.Header().Get("Referrer-Policy"))
	assert.Equal(t, "max-age=31536000", w.Header().Get("Strict-Transport-Security"))
	assert.Equal(t, "text/plain", w.Header().Get("Content-Type"))

	// HSTS only on HTTPS; an error page the proxy renders carries the rest.
	errorPage := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		pages.SetErrorResponse(w, r, http.StatusBadGateway, nil)
	})
	w = request(traffic.Headers(errorPage), "198.51.100.1:1", nil)
	assert.Equal(t, http.StatusBadGateway, w.Code)
	assert.Equal(t, "nosniff", w.Header().Get("X-Content-Type-Options"))
	assert.Empty(t, w.Header().Get("Strict-Transport-Security"))
}

func TestTrafficIsKeptWhileTheRulesStay(t *testing.T) {
	rules := config.TrafficRules{AllowedAddresses: []string{"198.51.100.0/24"}, Limit: &config.Limit{Average: 5, Period: config.Duration(time.Second), Burst: 5}}
	traffic := NewTraffic(rules, true)

	same := rules
	same.Limit = &config.Limit{Average: 5, Period: config.Duration(time.Second), Burst: 5}
	assert.True(t, traffic.Same(same, true))
	assert.False(t, traffic.Same(same, false))

	changed := same
	changed.Limit = &config.Limit{Average: 6, Period: config.Duration(time.Second), Burst: 5}
	assert.False(t, traffic.Same(changed, true))
	changed = same
	changed.AllowedAddresses = []string{"198.51.101.0/24"}
	assert.False(t, traffic.Same(changed, true))
	changed = same
	changed.Limit = nil
	assert.False(t, traffic.Same(changed, true))
}

func TestBlockingAppliesToCloudflareVisitorsOnly(t *testing.T) {
	blocking := NewBlocking(config.Blocking{Countries: []string{"cn", " RU "}, Addresses: []string{"203.0.113.0/24", "2001:db8::7"}})
	blocks := func(remote string, headers map[string]string) bool {
		var result bool
		request(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { result = blocking.Blocks(r) }), remote, headers)
		return result
	}

	assert.True(t, blocks("173.245.48.1:1", map[string]string{"Cf-Ipcountry": "CN"}))
	assert.True(t, blocks("173.245.48.1:1", map[string]string{"Cf-Ipcountry": "ru"}))
	assert.True(t, blocks("173.245.48.1:1", map[string]string{"Cf-Connecting-Ip": "203.0.113.50"}), "ranges match too")
	assert.True(t, blocks("173.245.48.1:1", map[string]string{"X-Forwarded-For": "2001:db8::7"}))
	assert.False(t, blocks("173.245.48.1:1", map[string]string{"Cf-Ipcountry": "DE", "Cf-Connecting-Ip": "198.51.100.1"}))

	// A direct visitor stays with the firewall: its Cf-Ipcountry is not even read.
	assert.False(t, blocks("198.51.100.1:1", map[string]string{"Cf-Ipcountry": "CN"}))

	var none *Blocking
	assert.False(t, none.Blocks(httptest.NewRequest(http.MethodGet, "/", nil)))
	require.False(t, NewBlocking(config.Blocking{}).Blocks(httptest.NewRequest(http.MethodGet, "/", nil)))
}
