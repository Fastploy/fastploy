package middleware

import (
	"net/http"
	"net/netip"
	"slices"
	"strings"

	"github.com/fastploy/fastploy/proxy/internal/clientip"
	"github.com/fastploy/fastploy/proxy/internal/config"
)

// Blocking is the Compute's blocked countries and addresses, applied to visitors Cloudflare forwards. Direct
// visitors stay with the Server firewall, so a spoofed Cf-Ipcountry from them is never read.
type Blocking struct {
	countries []string
	addresses []netip.Prefix
}

func NewBlocking(blocking config.Blocking) *Blocking {
	// The document was validated, so every address parses.
	addresses, _ := config.ParsePrefixes(blocking.Addresses)
	countries := make([]string, 0, len(blocking.Countries))
	for _, country := range blocking.Countries {
		countries = append(countries, strings.ToUpper(strings.TrimSpace(country)))
	}
	return &Blocking{countries: countries, addresses: addresses}
}

// Blocks reports whether the request comes from Cloudflare for a blocked country or a visitor inside a blocked
// address or range.
func (b *Blocking) Blocks(r *http.Request) bool {
	if b == nil || (len(b.countries) == 0 && len(b.addresses) == 0) {
		return false
	}
	source := clientip.SourceOf(r)
	if !source.FromCloudflare {
		return false
	}
	if country := strings.ToUpper(strings.TrimSpace(r.Header.Get("Cf-Ipcountry"))); country != "" &&
		slices.Contains(b.countries, country) {
		return true
	}
	return len(b.addresses) > 0 && allowed(b.addresses, cloudflareVisitor(r, source))
}

// cloudflareVisitor is the address Cloudflare reports in Cf-Connecting-Ip, or the visitor it appended to
// X-Forwarded-For when that header is missing.
func cloudflareVisitor(r *http.Request, source clientip.Source) netip.Addr {
	if addr, err := netip.ParseAddr(strings.TrimSpace(r.Header.Get("Cf-Connecting-Ip"))); err == nil {
		return addr.Unmap()
	}
	return source.CloudflareVisitor
}
