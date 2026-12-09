package gateway

import (
	"log/slog"
	"net"
	"net/http"
	"net/netip"
	"slices"
)

// cloudflareRanges are Cloudflare's published addresses (https://www.cloudflare.com/ips/): a connection from one of
// them carries the CF-Connecting-IP Cloudflare set.
var cloudflareRanges = []netip.Prefix{
	netip.MustParsePrefix("173.245.48.0/20"), netip.MustParsePrefix("103.21.244.0/22"),
	netip.MustParsePrefix("103.22.200.0/22"), netip.MustParsePrefix("103.31.4.0/22"),
	netip.MustParsePrefix("141.101.64.0/18"), netip.MustParsePrefix("108.162.192.0/18"),
	netip.MustParsePrefix("190.93.240.0/20"), netip.MustParsePrefix("188.114.96.0/20"),
	netip.MustParsePrefix("197.234.240.0/22"), netip.MustParsePrefix("198.41.128.0/17"),
	netip.MustParsePrefix("162.158.0.0/15"), netip.MustParsePrefix("104.16.0.0/13"),
	netip.MustParsePrefix("104.24.0.0/14"), netip.MustParsePrefix("172.64.0.0/13"),
	netip.MustParsePrefix("131.0.72.0/22"), netip.MustParsePrefix("2400:cb00::/32"),
	netip.MustParsePrefix("2606:4700::/32"), netip.MustParsePrefix("2803:f800::/32"),
	netip.MustParsePrefix("2405:b500::/32"), netip.MustParsePrefix("2405:8100::/32"),
	netip.MustParsePrefix("2a06:98c0::/29"), netip.MustParsePrefix("2c0f:f248::/32"),
}

// clientAddress is the address Cloudflare saw, when the connection comes from Cloudflare or from a trusted proxy
// (cloudflared), and otherwise the connection's own: anyone reaching the listener another way could name any address
// in CF-Connecting-IP. A header that is not an IP address did not come from Cloudflare either.
func (s *Server) clientAddress(request *http.Request) string {
	host, _, err := net.SplitHostPort(request.RemoteAddr)
	if err != nil {
		host = request.RemoteAddr
	}
	peer, err := netip.ParseAddr(host)
	if err != nil {
		return host
	}
	peer = peer.Unmap()
	trusted := func(prefix netip.Prefix) bool { return prefix.Contains(peer) }
	header := request.Header.Get("CF-Connecting-IP")
	if !slices.ContainsFunc(cloudflareRanges, trusted) && !slices.ContainsFunc(s.config.TrustedProxies, trusted) {
		if header != "" && !s.proxySeen.Load() && s.proxyWarned.CompareAndSwap(false, true) {
			slog.Warn("CF-Connecting-IP arrives from an address the gateway does not trust, and no connection has "+
				"come from a trusted proxy yet: every Agent counts as that address. Name cloudflared's address in "+
				"FP_AGENT_GATEWAY_TRUSTED_PROXIES", "from", peer.String())
		}
		return peer.String()
	}
	s.proxySeen.Store(true)
	if address, err := netip.ParseAddr(header); err == nil {
		return address.String()
	}
	return peer.String()
}
