// Package middleware holds Fastploy's request rules: an App's traffic protection (allowed addresses, the open
// request cap, the rate limit and security headers) and the Compute's blocking of visitors Cloudflare forwards.
package middleware

import (
	"cmp"
	"net/http"
	"net/netip"
	"time"

	"github.com/fastploy/fastploy/proxy/internal/clientip"
	"github.com/fastploy/fastploy/proxy/internal/config"
	"github.com/fastploy/fastploy/proxy/internal/pages"
)

// Refusal is called with the status of every request a rule refuses, for metrics.
type Refusal func(r *http.Request, status int)

// visitorKey is the address a route's rules judge, as clientip decides it, and its key in the counters.
func visitorKey(r *http.Request, throughCloudflare bool) (netip.Addr, string) {
	addr, ok := clientip.Visitor(r, throughCloudflare)
	if !ok {
		// No visitor: every such request shares one bucket.
		return netip.Addr{}, ""
	}
	return addr, addr.String()
}

// Traffic is a route's traffic protection, built once per set of rules so its counters survive a new document
// that leaves the rules alone.
type Traffic struct {
	rules             config.TrafficRules
	throughCloudflare bool
	allowed           []netip.Prefix
	inFlight          *inFlight
	rate              *rateLimiter
}

// NewTraffic builds the rules; it returns nil when there are none.
func NewTraffic(rules config.TrafficRules, throughCloudflare bool) *Traffic {
	if len(rules.AllowedAddresses) == 0 && rules.Limit == nil && !rules.SecurityHeaders {
		return nil
	}
	// The document was validated, so every address parses.
	allowed, _ := config.ParsePrefixes(rules.AllowedAddresses)
	traffic := &Traffic{rules: rules, throughCloudflare: throughCloudflare, allowed: allowed}
	if limit := rules.Limit; limit != nil {
		if limit.Concurrent > 0 {
			traffic.inFlight = newInFlight(limit.Concurrent)
		}
		traffic.rate = newRateLimiter(float64(limit.Average), limit.Period.Or(time.Second), cmp.Or(limit.Burst, limit.Average))
	}
	return traffic
}

// Same reports whether the traffic was built from these rules, so it can be kept.
func (t *Traffic) Same(rules config.TrafficRules, throughCloudflare bool) bool {
	if t == nil {
		return NewTraffic(rules, throughCloudflare) == nil
	}
	return t.throughCloudflare == throughCloudflare && equalRules(t.rules, rules)
}

func equalRules(a, b config.TrafficRules) bool {
	if a.SecurityHeaders != b.SecurityHeaders || len(a.AllowedAddresses) != len(b.AllowedAddresses) {
		return false
	}
	for i := range a.AllowedAddresses {
		if a.AllowedAddresses[i] != b.AllowedAddresses[i] {
			return false
		}
	}
	if a.Limit == nil || b.Limit == nil {
		return a.Limit == b.Limit
	}
	return *a.Limit == *b.Limit
}

// Visitor wraps next in the checks of who sends the request: allowed addresses (403), then the open request cap
// and the rate limit (429). They come before the redirect to HTTPS, so plain HTTP is checked too.
func (t *Traffic) Visitor(next http.Handler, refused Refusal) http.Handler {
	if t == nil || (len(t.allowed) == 0 && t.rate == nil) {
		return next
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		addr, key := visitorKey(r, t.throughCloudflare)
		if len(t.allowed) > 0 && !allowed(t.allowed, addr) {
			refuse(w, r, http.StatusForbidden, refused)
			return
		}
		if t.inFlight != nil {
			if !t.inFlight.acquire(key) {
				refuse(w, r, http.StatusTooManyRequests, refused)
				return
			}
			defer t.inFlight.release(key)
		}
		if t.rate != nil && !t.rate.wait(r, key, w) {
			refuse(w, r, http.StatusTooManyRequests, refused)
			return
		}
		next.ServeHTTP(w, r)
	})
}

// Headers wraps next in the security headers, when the rules ask for them.
func (t *Traffic) Headers(next http.Handler) http.Handler {
	if t == nil || !t.rules.SecurityHeaders {
		return next
	}
	return SecurityHeaders(next)
}

func refuse(w http.ResponseWriter, r *http.Request, status int, refused Refusal) {
	if refused != nil {
		refused(r, status)
	}
	pages.SetErrorResponse(w, r, status, nil)
}

func allowed(prefixes []netip.Prefix, addr netip.Addr) bool {
	if !addr.IsValid() {
		return false
	}
	addr = addr.Unmap()
	for _, prefix := range prefixes {
		if prefix.Contains(addr) {
			return true
		}
	}
	return false
}

// Allowed reports whether addr is inside one of the prefixes; an empty list allows everyone.
func Allowed(prefixes []netip.Prefix, addr netip.Addr) bool {
	return len(prefixes) == 0 || allowed(prefixes, addr)
}
