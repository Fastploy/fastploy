package v1

import "time"

// ProxyConfig is the proxy document: every hostname this Server serves as an entrance, the
// targets of each, the certificates, the Compute's blocking and Cloudflare's ranges, revisioned per Server
// (work.proxy.config.json). The Agent keeps the last one on disk and hands it to fastploy-proxy, which serves it with
// the control plane away. Every Server is an entrance.
type ProxyConfig struct {
	// CloudflareRanges are the only sources whose forwarded headers fastploy-proxy believes, as the control plane
	// fetched them; the firewall's exemptions read the same list.
	CloudflareRanges []string `json:"cloudflareRanges"`
	// DefaultCertificate answers a name no route serves, or no name at all: the Compute's wildcard.
	DefaultCertificate *string            `json:"defaultCertificate"`
	Certificates       []ProxyCertificate `json:"certificates"`
	Blocking           ProxyBlocking      `json:"blocking"`
	// DrainSeconds is how long a removed target, or a proxy being replaced, keeps its requests and WebSockets.
	DrainSeconds int             `json:"drainSeconds"`
	Routes       []ProxyRoute    `json:"routes"`
	TCPRoutes    []ProxyTCPRoute `json:"tcpRoutes"`
}

// ProxyCertificate is a certificate the control plane issued: its PEM chain, and its private key sealed to this
// Server's sealing key (age, base64), which only this Server can open.
type ProxyCertificate struct {
	ID        string `json:"id"`
	Chain     string `json:"chain"`
	SealedKey string `json:"sealedKey"`
}

// ProxyBlocking refuses requests Cloudflare forwards from these countries (ISO 3166 codes) and addresses or ranges.
type ProxyBlocking struct {
	Countries []string `json:"countries"`
	Addresses []string `json:"addresses"`
}

// ProxyRoute sends a hostname and path prefix to an App's Replicas over HTTP. ThroughCloudflare marks a hostname
// Cloudflare proxies, so a request that skips Cloudflare has no visitor address.
type ProxyRoute struct {
	ID                string `json:"id"`
	App               string `json:"app"`
	Host              string `json:"host"`
	PathPrefix        string `json:"pathPrefix"`
	ThroughCloudflare bool   `json:"throughCloudflare"`
	// Stopped marks a route whose App its owner stopped: the proxy answers with a page that says so, never with one
	// that asks the visitor to try again. Sent only to an Agent that names proxy.stopped, and only when true, so a
	// document for an Agent without it stays one it decodes.
	Stopped     bool             `json:"stopped,omitempty"`
	Targets     []ProxyTarget    `json:"targets"`
	HealthCheck ProxyHealthCheck `json:"healthCheck"`
	Traffic     ProxyTraffic     `json:"traffic"`
	// Protection lets through only visitors who sign in; nil leaves the App open.
	Protection *ProxyProtection `json:"protection"`
}

// ProxyProtection is an App's protection: Kind "password" asks for one of Logins with basic auth (none lets nobody
// in), VerifyURL and Cookie null; Kind "team" asks VerifyURL, the control plane, about every request, sending only
// the cookie named Cookie, Logins empty.
type ProxyProtection struct {
	Kind      string       `json:"kind"`
	Logins    []ProxyLogin `json:"logins"`
	VerifyURL *string      `json:"verifyUrl"`
	Cookie    *string      `json:"cookie"`
}

// ProxyLogin is a username and the bcrypt hash of its password; the password itself never reaches the Server.
type ProxyLogin struct {
	Username     string `json:"username"`
	PasswordHash string `json:"passwordHash"`
}

// ProxyTarget is one Replica's address, on this Server or on another one over wg0; Server is the Server it runs on, a
// locality hint load balancing ignores.
type ProxyTarget struct {
	Address string `json:"address"`
	Server  string `json:"server"`
}

// ProxyHealthCheck decides when a target takes requests: Path asks for a 2xx answer, no path asks for a connection.
type ProxyHealthCheck struct {
	Path            *string `json:"path"`
	Port            *int    `json:"port"`
	IntervalSeconds int     `json:"intervalSeconds"`
	TimeoutSeconds  int     `json:"timeoutSeconds"`
}

// ProxyTraffic is an App's traffic protection.
type ProxyTraffic struct {
	AllowedAddresses []string    `json:"allowedAddresses"`
	Limit            *ProxyLimit `json:"limit"`
	SecurityHeaders  bool        `json:"securityHeaders"`
}

// ProxyLimit is what one visitor may send: Average requests per PeriodSeconds with bursts up to Burst, and at most
// Concurrent open requests when that is set.
type ProxyLimit struct {
	Average       int  `json:"average"`
	PeriodSeconds int  `json:"periodSeconds"`
	Burst         int  `json:"burst"`
	Concurrent    *int `json:"concurrent"`
}

// ProxyTCPRoute is a public database. Protocol "tls" terminates TLS for its hostname on a shared port (PostgreSQL,
// its pooler, Redis, MongoDB) and passes the plain stream to its Replicas; "mysql" is MySQL's and MariaDB's TLS gate on
// a port of the database's own, which lets through only clients that ask for TLS and leaves TLS to the server.
// AllowedAddresses compare the connection's own address.
type ProxyTCPRoute struct {
	ID               string        `json:"id"`
	App              string        `json:"app"`
	Protocol         string        `json:"protocol"`
	Port             int           `json:"port"`
	Host             string        `json:"host"`
	Targets          []ProxyTarget `json:"targets"`
	AllowedAddresses []string      `json:"allowedAddresses"`
}

// ProxyStats answers GET agent:80/v1/proxy/stats (proxy.stats.json), which the Agent passes on from fastploy-proxy's
// /stats: when the proxy process started, which its totals count from, the upper bounds in seconds of its latency
// buckets, and each App's traffic.
type ProxyStats struct {
	StartedAt      time.Time                `json:"startedAt"`
	LatencyBuckets []float64                `json:"latencyBuckets"`
	Apps           map[string]ProxyAppStats `json:"apps"`
}

// ProxyAppStats is one App's traffic: over the last minute its requests, their rate, latency percentiles in seconds,
// the requests open now and those traffic protection refused (429 and 403), for autoscaling; and its totals since the
// proxy started, for the usage sampler.
type ProxyAppStats struct {
	Requests      uint64         `json:"requests"`
	RatePerSecond float64        `json:"ratePerSecond"`
	P50           float64        `json:"p50"`
	P95           float64        `json:"p95"`
	InFlight      int64          `json:"inFlight"`
	RateLimited   uint64         `json:"rateLimited"`
	Blocked       uint64         `json:"blocked"`
	Totals        ProxyAppTotals `json:"totals"`
}

// ProxyAppTotals count since the proxy started: the requests the App answered (neither a refusal nor the redirect to
// HTTPS, nor a WebSocket) by status class (2xx to 5xx), the sum of their durations in seconds, their latency buckets
// (each bucket's own count, in the order of LatencyBuckets, and the requests past the last bound), and the requests
// traffic protection refused.
type ProxyAppTotals struct {
	Requests        uint64            `json:"requests"`
	Responses       map[string]uint64 `json:"responses"`
	DurationSeconds float64           `json:"durationSeconds"`
	Buckets         []uint64          `json:"buckets"`
	RateLimited     uint64            `json:"rateLimited"`
	Blocked         uint64            `json:"blocked"`
}
