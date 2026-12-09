// Package clientip decides whose forwarded headers to believe. Only Cloudflare's ranges, as the control plane ships
// them, may say who the visitor is; every other source has its forwarded and Cloudflare headers removed, so an App
// that trusts Cf-Connecting-Ip or X-Forwarded-For cannot be fooled by a direct request.
package clientip

import (
	"context"
	"net"
	"net/http"
	"net/netip"
	"strings"
	"sync/atomic"
)

// CompiledCloudflare are Cloudflare's published ranges, trusted on a first boot until the first document arrives.
var CompiledCloudflare = []string{
	"173.245.48.0/20", "103.21.244.0/22", "103.22.200.0/22", "103.31.4.0/22", "141.101.64.0/18",
	"108.162.192.0/18", "190.93.240.0/20", "188.114.96.0/20", "197.234.240.0/22", "198.41.128.0/17",
	"162.158.0.0/15", "104.16.0.0/13", "104.24.0.0/14", "172.64.0.0/13", "131.0.72.0/22",
	"2400:cb00::/32", "2606:4700::/32", "2803:f800::/32", "2405:b500::/32", "2405:8100::/32",
	"2a06:98c0::/29", "2c0f:f248::/32",
}

// untrustedHeaders are dropped from every request that does not come from a trusted source, with every Cf-* one.
var untrustedHeaders = []string{
	"X-Forwarded-For", "X-Forwarded-Proto", "X-Forwarded-Host", "X-Forwarded-Port", "X-Forwarded-Server",
	"Forwarded", "X-Real-Ip", "True-Client-Ip",
}

// Trust is the current set of trusted ranges; a new document replaces it without a restart.
type Trust struct {
	prefixes atomic.Pointer[[]netip.Prefix]
}

func NewTrust(prefixes []netip.Prefix) *Trust {
	trust := &Trust{}
	trust.Set(prefixes)
	return trust
}

func (t *Trust) Set(prefixes []netip.Prefix) {
	copied := append([]netip.Prefix(nil), prefixes...)
	t.prefixes.Store(&copied)
}

func (t *Trust) Contains(addr netip.Addr) bool {
	addr = addr.Unmap()
	for _, prefix := range *t.prefixes.Load() {
		if prefix.Contains(addr) {
			return true
		}
	}
	return false
}

// Source is who sent a request: the connection's own address, whether that is Cloudflare, and the visitor
// Cloudflare reported.
type Source struct {
	Addr           netip.Addr
	FromCloudflare bool
	// CloudflareVisitor is the rightmost X-Forwarded-For entry of a request from Cloudflare, which Cloudflare
	// appended itself; anything the visitor wrote sits to its left.
	CloudflareVisitor netip.Addr
}

type contextKey struct{}

// SourceOf is the request's source, as the middleware recorded it.
func SourceOf(r *http.Request) Source {
	source, ok := r.Context().Value(contextKey{}).(Source)
	if !ok {
		return Source{Addr: remoteAddr(r.RemoteAddr)}
	}
	return source
}

// Visitor is the address traffic rules judge: the visitor Cloudflare reported for a route Cloudflare proxies, or
// the connection's own address for every other route. A request that skips Cloudflare to reach a route it proxies
// has no visitor (false), so allowed addresses refuse it and limits put it in one shared bucket.
func Visitor(r *http.Request, throughCloudflare bool) (netip.Addr, bool) {
	source := SourceOf(r)
	if !throughCloudflare {
		return source.Addr, source.Addr.IsValid()
	}
	if !source.FromCloudflare {
		return netip.Addr{}, false
	}
	return source.CloudflareVisitor, source.CloudflareVisitor.IsValid()
}

// Middleware records each request's source and strips the headers an untrusted source may not set.
func Middleware(trust *Trust, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		source := Source{Addr: remoteAddr(r.RemoteAddr)}
		if source.Addr.IsValid() && trust.Contains(source.Addr) {
			source.FromCloudflare = true
			source.CloudflareVisitor = rightmostForwarded(r.Header.Values("X-Forwarded-For"))
		} else {
			StripUntrusted(r.Header)
		}
		next.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), contextKey{}, source)))
	})
}

// StripUntrusted removes the forwarded headers and every Cf-* header.
func StripUntrusted(header http.Header) {
	for _, name := range untrustedHeaders {
		header.Del(name)
	}
	for name := range header {
		if strings.HasPrefix(name, "Cf-") {
			delete(header, name)
		}
	}
}

func rightmostForwarded(values []string) netip.Addr {
	if len(values) == 0 {
		return netip.Addr{}
	}
	entries := strings.Split(values[len(values)-1], ",")
	addr, err := netip.ParseAddr(strings.TrimSpace(entries[len(entries)-1]))
	if err != nil {
		return netip.Addr{}
	}
	return addr.Unmap()
}

func remoteAddr(value string) netip.Addr {
	host, _, err := net.SplitHostPort(value)
	if err != nil {
		host = value
	}
	addr, err := netip.ParseAddr(host)
	if err != nil {
		return netip.Addr{}
	}
	return addr.Unmap().WithZone("")
}
