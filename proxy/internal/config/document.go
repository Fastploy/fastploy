// Package config is the proxy's desired-state document: everything the proxy serves, sent whole by the Agent over
// the control socket and persisted atomically, so the proxy serves the same state after any restart.
package config

import (
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"

	"golang.org/x/crypto/bcrypt"
)

const (
	DefaultDrainTimeout       = 30 * time.Second
	DefaultHealthTimeout      = 30 * time.Second
	DefaultHealthInterval     = time.Second
	DefaultHealthCheckTimeout = 5 * time.Second
	DefaultResponseTimeout    = 600 * time.Second
)

var ErrInvalid = errors.New("invalid proxy document")

// Document is one revision of everything the proxy serves.
type Document struct {
	// Revision names the document; the proxy reports the revision it applied.
	Revision string `json:"revision"`
	// TrustedProxies are the sources whose forwarded headers are honoured.
	TrustedProxies TrustedProxies `json:"trustedProxies"`
	// Certificates are served by SNI; DefaultCertificate answers names no route uses, or no name at all.
	Certificates       []Certificate `json:"certificates"`
	DefaultCertificate string        `json:"defaultCertificate,omitempty"`
	// Blocking refuses requests Cloudflare forwards from blocked countries and addresses, on HTTPS.
	Blocking Blocking `json:"blocking"`
	// SourceAddress, when set, is the local address every connection to a target leaves from.
	SourceAddress string `json:"sourceAddress,omitempty"`
	// DrainTimeout bounds how long a removed target, or a process being replaced, keeps its requests and
	// WebSockets. HealthTimeout bounds how long an apply waits for new targets to pass their health check.
	DrainTimeout  Duration   `json:"drainTimeout,omitempty"`
	HealthTimeout Duration   `json:"healthTimeout,omitempty"`
	Routes        []Route    `json:"routes"`
	TCPRoutes     []TCPRoute `json:"tcpRoutes"`
}

type TrustedProxies struct {
	// Cloudflare are Cloudflare's address ranges, as the control plane fetched them.
	Cloudflare []string `json:"cloudflare"`
}

// Certificate is a PEM certificate chain and key the Agent wrote; its names come from the certificate itself.
type Certificate struct {
	ID       string `json:"id"`
	CertFile string `json:"certFile"`
	KeyFile  string `json:"keyFile"`
}

type Blocking struct {
	// Countries are ISO 3166 codes compared with Cf-Ipcountry, case-insensitively.
	Countries []string `json:"countries"`
	// Addresses are single addresses or ranges compared with the visitor Cloudflare forwards.
	Addresses []string `json:"addresses"`
}

// Route sends one hostname and path prefix to an App's targets over HTTP.
type Route struct {
	ID    string `json:"id"`
	AppID string `json:"appId"`
	// Host is a hostname, or a one-label wildcard such as *.example.com.
	Host       string `json:"host"`
	PathPrefix string `json:"pathPrefix,omitempty"`
	// ThroughCloudflare marks a hostname Cloudflare proxies: only a request from Cloudflare has a visitor address.
	ThroughCloudflare bool `json:"throughCloudflare,omitempty"`
	// Stopped marks a route whose App its owner stopped: every request gets the page that says so.
	Stopped     bool         `json:"stopped,omitempty"`
	Targets     []Target     `json:"targets"`
	HealthCheck HealthCheck  `json:"healthCheck"`
	Traffic     TrafficRules `json:"traffic"`
	// Protection, when set, lets through only visitors who sign in: with a login, or through team login.
	Protection *Protection `json:"protection,omitempty"`
	Buffering  Buffering   `json:"buffering"`
	// ResponseTimeout bounds the wait for a target's response headers.
	ResponseTimeout Duration `json:"responseTimeout,omitempty"`
}

// Target is one Replica's address: on this Server, or on another one over wg0.
type Target struct {
	Address string `json:"address"`
	// ServerID names the Server the Replica runs on, a locality hint load balancing ignores.
	ServerID string `json:"serverId,omitempty"`
}

// HealthCheck decides when a target takes requests. Without a path, a target is healthy once it accepts a
// connection.
type HealthCheck struct {
	Path     string   `json:"path,omitempty"`
	Port     int      `json:"port,omitempty"`
	Host     string   `json:"host,omitempty"`
	Interval Duration `json:"interval,omitempty"`
	Timeout  Duration `json:"timeout,omitempty"`
}

// TrafficRules are an App's traffic protection.
type TrafficRules struct {
	// AllowedAddresses, when not empty, refuse every other visitor with 403.
	AllowedAddresses []string `json:"allowedAddresses,omitempty"`
	// Limit, when set, caps each visitor's request rate and open requests with 429.
	Limit *Limit `json:"limit,omitempty"`
	// SecurityHeaders adds HSTS, nosniff, a referrer policy and SAMEORIGIN framing to every response.
	SecurityHeaders bool `json:"securityHeaders,omitempty"`
}

// Limit is what one visitor may send: Average requests per Period with bursts up to Burst, and at most
// Concurrent open requests when that is set.
type Limit struct {
	Average    int      `json:"average"`
	Period     Duration `json:"period"`
	Burst      int      `json:"burst,omitempty"`
	Concurrent int      `json:"concurrent,omitempty"`
}

const (
	ProtectionPassword = "password"
	ProtectionTeam     = "team"
)

// Protection keeps out visitors who may not reach the App. Password protection asks for one of Logins with basic
// auth; without logins nobody gets in. Team login asks VerifyURL, the control plane, about every request, sending
// only the cookie named Cookie.
type Protection struct {
	Kind      string  `json:"kind"`
	Logins    []Login `json:"logins,omitempty"`
	VerifyURL string  `json:"verifyUrl,omitempty"`
	Cookie    string  `json:"cookie,omitempty"`
}

// Login is a username and the bcrypt hash of its password: the password itself never reaches the Server.
type Login struct {
	Username     string `json:"username"`
	PasswordHash string `json:"passwordHash"`
}

// Buffering holds whole requests or responses before they move on; the sizes are bytes, 0 for no limit.
type Buffering struct {
	Requests        bool  `json:"requests,omitempty"`
	Responses       bool  `json:"responses,omitempty"`
	MaxMemory       int64 `json:"maxMemory,omitempty"`
	MaxRequestBody  int64 `json:"maxRequestBody,omitempty"`
	MaxResponseBody int64 `json:"maxResponseBody,omitempty"`
}

// The protocols of a TCP route.
const (
	// ProtocolTLS terminates TLS on a shared port, routed by the name the client asks for (SNI).
	ProtocolTLS = "tls"
	// ProtocolMySQL is MySQL's and MariaDB's TLS gate on a port of the database's own: their protocol starts with the
	// server's greeting, so nothing can route it by name, and the server does TLS itself.
	ProtocolMySQL = "mysql"
)

// TCPRoute is a public database. With ProtocolTLS (the default) it terminates TLS on a shared port for one hostname and
// passes the plain stream to the App's targets; with ProtocolMySQL it holds its port alone, relays the server's
// greeting and lets through only a client that asks for TLS, without decrypting anything. AllowedAddresses compare
// the connection's own address, before anything reaches a target.
type TCPRoute struct {
	ID               string   `json:"id"`
	AppID            string   `json:"appId"`
	Protocol         string   `json:"protocol,omitempty"`
	Port             int      `json:"port"`
	Host             string   `json:"host"`
	Targets          []Target `json:"targets"`
	AllowedAddresses []string `json:"allowedAddresses,omitempty"`
}

// Duration is a time.Duration written as Go writes one, such as "30s".
type Duration time.Duration

func (d Duration) MarshalJSON() ([]byte, error) {
	return json.Marshal(time.Duration(d).String())
}

func (d *Duration) UnmarshalJSON(data []byte) error {
	var text string
	if err := json.Unmarshal(data, &text); err != nil {
		return err
	}
	parsed, err := time.ParseDuration(text)
	if err != nil {
		return err
	}
	*d = Duration(parsed)
	return nil
}

// Or is the duration, or fallback when it is not set.
func (d Duration) Or(fallback time.Duration) time.Duration {
	if d <= 0 {
		return fallback
	}
	return time.Duration(d)
}

// Parse reads and validates a document, normalizing hosts and path prefixes.
func Parse(data []byte) (*Document, error) {
	var doc Document
	if err := json.Unmarshal(data, &doc); err != nil {
		return nil, fmt.Errorf("%w: %w", ErrInvalid, err)
	}
	if err := doc.normalizeAndValidate(); err != nil {
		return nil, err
	}
	return &doc, nil
}

func invalid(format string, args ...any) error {
	return fmt.Errorf("%w: %s", ErrInvalid, fmt.Sprintf(format, args...))
}

func (d *Document) normalizeAndValidate() error {
	if d.Revision == "" {
		return invalid("revision is required")
	}
	if _, err := ParsePrefixes(d.TrustedProxies.Cloudflare); err != nil {
		return invalid("trustedProxies.cloudflare: %v", err)
	}
	if _, err := ParsePrefixes(d.Blocking.Addresses); err != nil {
		return invalid("blocking.addresses: %v", err)
	}
	if d.SourceAddress != "" {
		if _, err := netip.ParseAddr(d.SourceAddress); err != nil {
			return invalid("sourceAddress: %v", err)
		}
	}
	if err := d.validateCertificates(); err != nil {
		return err
	}
	if err := d.validateRoutes(); err != nil {
		return err
	}
	return d.validateTCPRoutes()
}

func (d *Document) validateCertificates() error {
	ids := map[string]bool{}
	for _, certificate := range d.Certificates {
		if certificate.ID == "" || certificate.CertFile == "" || certificate.KeyFile == "" {
			return invalid("a certificate needs an id, a certFile and a keyFile")
		}
		if ids[certificate.ID] {
			return invalid("certificate %q appears twice", certificate.ID)
		}
		ids[certificate.ID] = true
	}
	if d.DefaultCertificate != "" && !ids[d.DefaultCertificate] {
		return invalid("defaultCertificate %q is not a certificate", d.DefaultCertificate)
	}
	return nil
}

func (d *Document) validateRoutes() error {
	ids := map[string]bool{}
	bindings := map[string]string{}
	for i := range d.Routes {
		route := &d.Routes[i]
		route.Host = strings.ToLower(strings.TrimSuffix(route.Host, "."))
		route.PathPrefix = NormalizePathPrefix(route.PathPrefix)
		if err := route.validate(); err != nil {
			return err
		}
		if ids[route.ID] {
			return invalid("route %q appears twice", route.ID)
		}
		ids[route.ID] = true
		binding := route.Host + route.PathPrefix
		if other, taken := bindings[binding]; taken {
			return invalid("routes %q and %q both serve %s", other, route.ID, binding)
		}
		bindings[binding] = route.ID
	}
	return nil
}

func (r *Route) validate() error {
	if r.ID == "" || r.AppID == "" {
		return invalid("a route needs an id and an appId")
	}
	if !validHost(r.Host) {
		return invalid("route %q: %q is not a hostname", r.ID, r.Host)
	}
	if err := validateTargets(r.Targets); err != nil {
		return invalid("route %q: %v", r.ID, err)
	}
	if r.HealthCheck.Port < 0 || r.HealthCheck.Port > 65535 {
		return invalid("route %q: health check port %d", r.ID, r.HealthCheck.Port)
	}
	if r.HealthCheck.Path != "" && !strings.HasPrefix(r.HealthCheck.Path, "/") {
		return invalid("route %q: the health check path must start with /", r.ID)
	}
	if _, err := ParsePrefixes(r.Traffic.AllowedAddresses); err != nil {
		return invalid("route %q: allowedAddresses: %v", r.ID, err)
	}
	if err := r.Protection.validate(); err != nil {
		return invalid("route %q: protection: %v", r.ID, err)
	}
	if limit := r.Traffic.Limit; limit != nil {
		if limit.Average <= 0 || limit.Period <= 0 || limit.Burst < 0 || limit.Concurrent < 0 {
			return invalid("route %q: a limit needs a positive average and period", r.ID)
		}
		if limit.Burst == 0 {
			limit.Burst = limit.Average
		}
	}
	return nil
}

func (p *Protection) validate() error {
	if p == nil {
		return nil
	}
	switch p.Kind {
	case ProtectionPassword:
		for _, login := range p.Logins {
			if login.Username == "" || strings.Contains(login.Username, ":") {
				return fmt.Errorf("the username %q cannot sign in with basic auth", login.Username)
			}
			if _, err := bcrypt.Cost([]byte(login.PasswordHash)); err != nil {
				return fmt.Errorf("the password of %q is not a bcrypt hash", login.Username)
			}
		}
		return nil
	case ProtectionTeam:
		verify, err := url.Parse(p.VerifyURL)
		if err != nil || (verify.Scheme != "https" && verify.Scheme != "http") || verify.Host == "" {
			return fmt.Errorf("the verify URL %q is not an absolute HTTP address", p.VerifyURL)
		}
		if !validCookieName(p.Cookie) {
			return fmt.Errorf("%q is not a cookie name", p.Cookie)
		}
		return nil
	}
	return fmt.Errorf("unknown kind %q", p.Kind)
}

func validCookieName(name string) bool {
	return name != "" && !strings.ContainsFunc(name, func(r rune) bool {
		return r <= ' ' || r >= 0x7f || strings.ContainsRune(`()<>@,;:\"/[]?={}`, r)
	})
}

func (d *Document) validateTCPRoutes() error {
	ids := map[string]bool{}
	bindings := map[string]string{}
	// protocols holds each port's protocol and the route that set it: a MySQL gate holds its port alone.
	protocols := map[int]*TCPRoute{}
	for i := range d.TCPRoutes {
		route := &d.TCPRoutes[i]
		if err := route.normalizeAndValidate(); err != nil {
			return err
		}
		if ids[route.ID] {
			return invalid("TCP route %q appears twice", route.ID)
		}
		ids[route.ID] = true
		if other := protocols[route.Port]; other != nil && (other.Protocol == ProtocolMySQL || route.Protocol == ProtocolMySQL) {
			return invalid("TCP routes %q and %q both use port %d", other.ID, route.ID, route.Port)
		}
		protocols[route.Port] = route
		binding := strconv.Itoa(route.Port) + "/" + route.Host
		if other, taken := bindings[binding]; taken {
			return invalid("TCP routes %q and %q both serve %s", other, route.ID, binding)
		}
		bindings[binding] = route.ID
	}
	return nil
}

func (r *TCPRoute) normalizeAndValidate() error {
	r.Host = strings.ToLower(strings.TrimSuffix(r.Host, "."))
	if r.Protocol == "" {
		r.Protocol = ProtocolTLS
	}
	if r.ID == "" || r.AppID == "" {
		return invalid("a TCP route needs an id and an appId")
	}
	if r.Protocol != ProtocolTLS && r.Protocol != ProtocolMySQL {
		return invalid("TCP route %q: the protocol %q is unknown", r.ID, r.Protocol)
	}
	if r.Port < 1 || r.Port > 65535 {
		return invalid("TCP route %q: port %d", r.ID, r.Port)
	}
	if !validHost(r.Host) {
		return invalid("TCP route %q: %q is not a hostname", r.ID, r.Host)
	}
	if err := validateTargets(r.Targets); err != nil {
		return invalid("TCP route %q: %v", r.ID, err)
	}
	if _, err := ParsePrefixes(r.AllowedAddresses); err != nil {
		return invalid("TCP route %q: allowedAddresses: %v", r.ID, err)
	}
	return nil
}

func validateTargets(targets []Target) error {
	seen := map[string]bool{}
	for _, target := range targets {
		host, port, err := net.SplitHostPort(target.Address)
		if err != nil || host == "" {
			return fmt.Errorf("target %q is not host:port", target.Address)
		}
		if number, err := strconv.Atoi(port); err != nil || number < 1 || number > 65535 {
			return fmt.Errorf("target %q has no valid port", target.Address)
		}
		if seen[target.Address] {
			return fmt.Errorf("target %q appears twice", target.Address)
		}
		seen[target.Address] = true
	}
	return nil
}

func validHost(host string) bool {
	name := strings.TrimPrefix(host, "*.")
	if name == "" || strings.Contains(name, "*") || len(host) > 253 {
		return false
	}
	return !slices.ContainsFunc(strings.Split(name, "."), func(label string) bool {
		return label == "" || len(label) > 63 || strings.ContainsFunc(label, func(r rune) bool {
			return !(r == '-' || r == '_' || ('a' <= r && r <= 'z') || ('0' <= r && r <= '9'))
		})
	})
}

// NormalizePathPrefix writes a prefix as "/" or "/a/b", without a trailing slash.
func NormalizePathPrefix(prefix string) string {
	return "/" + strings.Trim(prefix, "/")
}

// ParsePrefixes reads addresses and ranges; a single address becomes its full-length prefix and an IPv4-mapped
// IPv6 address its IPv4 form.
func ParsePrefixes(values []string) ([]netip.Prefix, error) {
	prefixes := make([]netip.Prefix, 0, len(values))
	for _, value := range values {
		prefix, err := parsePrefix(strings.TrimSpace(value))
		if err != nil {
			return nil, err
		}
		prefixes = append(prefixes, prefix)
	}
	return prefixes, nil
}

func parsePrefix(value string) (netip.Prefix, error) {
	if !strings.Contains(value, "/") {
		addr, err := netip.ParseAddr(value)
		if err != nil {
			return netip.Prefix{}, err
		}
		addr = addr.Unmap()
		return netip.PrefixFrom(addr, addr.BitLen()), nil
	}
	prefix, err := netip.ParsePrefix(value)
	if err != nil {
		return netip.Prefix{}, err
	}
	if prefix.Addr().Is4In6() && prefix.Bits() >= 96 {
		prefix = netip.PrefixFrom(prefix.Addr().Unmap(), prefix.Bits()-96)
	}
	return prefix.Masked(), nil
}
