package gateway

import (
	"context"
	"crypto/subtle"
	"errors"
	"net"
	"net/http"
	"net/http/httputil"
	"net/netip"
	"net/url"
	"strings"
	"sync/atomic"
	"time"

	"github.com/gorilla/websocket"
)

// gatewayKeyHeader is a header the gateway never passes on.
const gatewayKeyHeader = "X-Fastploy-Gateway-Key"

type Config struct {
	AppUpstreamURL string
	GatewayKey     string
	// AuthorizationTimeout bounds each call that asks the API about a session.
	AuthorizationTimeout time.Duration
	// InstanceURL is where the API and the worker reach this gateway's internal API; each session's AgentSession
	// row names it, so the API can close a session on the gateway that holds it.
	InstanceURL string
	// ReportInterval is how often the gateway reports its live sessions to the API (Run).
	ReportInterval time.Duration
	// SilentAfter is how long a session may go without answering the gateway's pings before the gateway ends it, so
	// the API learns within that long that a Server stopped; remotedialer alone waits 60 seconds. The
	// gateway pings every quarter of it.
	SilentAfter time.Duration
	// ChallengesPerMinute and SessionsPerMinute limit what one address (an IPv6 address by its /64) may ask of this
	// gateway.
	ChallengesPerMinute int
	SessionsPerMinute   int
	// MaxOpening is how many sessions this gateway asks the API about at once; past it, an upgrade is answered 503
	// at once, so a flood of upgrades from many addresses cannot pile requests onto the API.
	MaxOpening int
	// AgentsHost is agents.<platform domain>: only requests to it, or to a loopback address in development, are sent to
	// the API's protocol 1 mount. Every host when empty.
	AgentsHost string
	// TrustedProxies are the proxies besides Cloudflare whose CF-Connecting-IP the gateway takes
	// (FP_AGENT_GATEWAY_TRUSTED_PROXIES): cloudflared reaches the gateway through Docker's published port, so its
	// connections arrive from the container network's gateway.
	TrustedProxies []netip.Prefix
}

func (c Config) withDefaults() Config {
	if c.AuthorizationTimeout == 0 {
		c.AuthorizationTimeout = 2 * time.Second
	}
	if c.InstanceURL == "" {
		c.InstanceURL = "http://127.0.0.1:3901"
	}
	if c.ReportInterval == 0 {
		c.ReportInterval = 20 * time.Second
	}
	if c.SilentAfter == 0 {
		c.SilentAfter = 20 * time.Second
	}
	if c.ChallengesPerMinute == 0 {
		c.ChallengesPerMinute = 300
	}
	if c.SessionsPerMinute == 0 {
		c.SessionsPerMinute = 300
	}
	if c.MaxOpening == 0 {
		c.MaxOpening = 256
	}
	return c
}

type Server struct {
	config Config
	// proxySeen is set once a connection came from Cloudflare or a trusted proxy; until then a CF-Connecting-IP on an
	// untrusted connection is warned about once (proxyWarned): the trusted proxies are probably misconfigured.
	proxySeen   atomic.Bool
	proxyWarned atomic.Bool
	key         []byte
	instanceID  string
	appURL      *url.URL
	appClient   *http.Client
	webProxy    *httputil.ReverseProxy

	// reportClient sends reports, each bounded by its own context rather than the session's 2 seconds.
	reportClient   *http.Client
	sessions       *sessionRegistry
	upgrader       websocket.Upgrader
	challengeLimit *addressLimiter
	sessionLimit   *addressLimiter
	// opening holds a slot for each session the API is being asked about (MaxOpening).
	opening chan struct{}
}

func New(config Config) (*Server, error) {
	config = config.withDefaults()
	if len(config.GatewayKey) < 32 {
		return nil, errors.New("gateway key must contain at least 32 characters")
	}
	appURL, err := url.Parse(config.AppUpstreamURL)
	if err != nil || appURL.Scheme == "" || appURL.Host == "" {
		return nil, errors.New("valid app upstream URL is required")
	}
	if !privateInstanceURL(config.InstanceURL) {
		// The API refuses every session that names a URL it would not send the gateway key to.
		return nil, errors.New("the gateway's instance URL must be a plain http:// URL on a private address or name")
	}
	instanceID, err := newSessionID()
	if err != nil {
		return nil, err
	}
	server := &Server{
		config:         config,
		key:            []byte(config.GatewayKey),
		instanceID:     instanceID,
		appURL:         appURL,
		appClient:      &http.Client{Timeout: config.AuthorizationTimeout},
		reportClient:   &http.Client{},
		sessions:       newSessionRegistry(),
		upgrader:       websocket.Upgrader{HandshakeTimeout: 10 * time.Second},
		challengeLimit: newAddressLimiter(config.ChallengesPerMinute, time.Minute),
		sessionLimit:   newAddressLimiter(config.SessionsPerMinute, time.Minute),
		opening:        make(chan struct{}, config.MaxOpening),
	}
	server.webProxy = httputil.NewSingleHostReverseProxy(appURL)
	server.webProxy.ModifyResponse = keepPagesUnchanged
	originalDirector := server.webProxy.Director
	server.webProxy.Director = func(request *http.Request) {
		originalDirector(request)
		stripInternalHeaders(request.Header)
	}
	server.webProxy.ErrorHandler = func(response http.ResponseWriter, _ *http.Request, _ error) {
		http.Error(response, "Fastploy application is unavailable.", http.StatusBadGateway)
	}
	return server, nil
}

// keepPagesUnchanged keeps Cloudflare from rewriting a page, such as an email address on it. Only pages: Cloudflare
// compresses nothing that says no-transform, and the dashboard's scripts and styles are over a megabyte without it.
func keepPagesUnchanged(response *http.Response) error {
	if strings.HasPrefix(response.Header.Get("Content-Type"), "text/html") {
		response.Header.Add("Cache-Control", "no-transform")
	}
	return nil
}

func (s *Server) PublicHandler() http.Handler {
	return http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		switch {
		case request.URL.Path == challengePath:
			s.serveChallenge(response, request)
			return
		case request.URL.Path == sessionPath:
			s.serveSession(response, request)
			return
		case internalPath(request.URL.Path):
			// The API's gateway-only routes are for this gateway's own calls, never the public's.
			http.NotFound(response, request)
			return
		}
		if request.URL.Path == installScriptPath && request.URL.RawPath == "" && s.agentsRequest(request) {
			// install.sh, which the API serves beside protocol 1.
			request.URL.Path = agentProtocolMount + installScriptPath
		} else if strings.HasPrefix(request.URL.Path, "/v1/") && s.agentsRequest(request) {
			// Protocol 1's endpoints on agents.<platform domain>, which the API serves under /api/agent. The target
			// is prefixed as received, never cleaned: the API checks the Agent's signature over it.
			request.URL.Path = agentProtocolMount + request.URL.Path
			if request.URL.RawPath != "" {
				request.URL.RawPath = agentProtocolMount + request.URL.RawPath
			}
		}
		s.webProxy.ServeHTTP(response, request)
	})
}

// agentsRequest says whether a request is for agents.<platform domain>, or for a loopback address, where a development
// Agent reaches its gateway.
func (s *Server) agentsRequest(request *http.Request) bool {
	if s.config.AgentsHost == "" {
		return true
	}
	host := strings.ToLower(request.Host)
	if name, _, err := net.SplitHostPort(host); err == nil {
		host = name
	}
	host = strings.Trim(host, "[]")
	if address, err := netip.ParseAddr(host); err == nil && address.IsLoopback() {
		return true
	}
	return host == "localhost" || host == strings.ToLower(s.config.AgentsHost)
}

// agentProtocolMount is where the API serves protocol 1 (src/api/agent/v1, AGENT_PROTOCOL_MOUNT).
const agentProtocolMount = "/api/agent"

// installScriptPath is the installer a person runs with curl on a new Server.
const installScriptPath = "/install.sh"

func (s *Server) InternalHandler() http.Handler {
	return http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		if !validGatewayAuthorization(request.Header.Get("Authorization"), s.config.GatewayKey) {
			response.Header().Set("WWW-Authenticate", "Bearer")
			http.Error(response, "Unauthorized.", http.StatusUnauthorized)
			return
		}
		if request.URL.Path == "/sessions" && request.Method == http.MethodGet {
			writeJSON(response, http.StatusOK, map[string][]sessionInfo{"sessions": s.sessions.list()})
			return
		}
		if serverID, rest, ok := parseServerPath(request.URL.Path); ok {
			s.serveServer(response, request, serverID, rest)
			return
		}
		http.NotFound(response, request)
	})
}

// errAgentRedirect refuses an Agent's redirect: the gateway neither follows nor passes one on.
var errAgentRedirect = errors.New("Agent redirects are not allowed")

// agentProxy sends a request to address on an Agent through transport, never following or passing on a redirect.
func agentProxy(address string, transport http.RoundTripper, unavailable string) *httputil.ReverseProxy {
	return &httputil.ReverseProxy{
		Rewrite: func(request *httputil.ProxyRequest) {
			request.SetURL(&url.URL{Scheme: "http", Host: address})
			request.Out.Host = address
			request.Out.Header.Del("Authorization")
			stripInternalHeaders(request.Out.Header)
		},
		Transport: transport,
		ModifyResponse: func(response *http.Response) error {
			if response.StatusCode >= 300 && response.StatusCode < 400 {
				return errAgentRedirect
			}
			return nil
		},
		ErrorHandler: func(response http.ResponseWriter, _ *http.Request, _ error) {
			response.Header().Set("Retry-After", "3")
			http.Error(response, unavailable, http.StatusServiceUnavailable)
		},
	}
}

const (
	// agentAnswerWait is how long an Agent may take to begin its answer once it has the whole request.
	agentAnswerWait = 30 * time.Second
	// registryAnswerWait is the same for the Server's registry, which answers a layer only once its storage holds the
	// last part: megabytes, over the Server's own link. The Agent waits as long for the registry.
	registryAnswerWait = 5 * time.Minute
	// registryPrefix is where agent:80 serves the registry (agent/internal/registry, Prefix).
	registryPrefix = "/v1/system/registry/"
)

// sessionTransport sends a session's requests, and waits longer for the answers of the Server's registry.
type sessionTransport struct{ agent, registry *http.Transport }

func newSessionTransport(dial func(context.Context) (net.Conn, error)) *sessionTransport {
	return &sessionTransport{agent: tunnelTransport(dial, agentAnswerWait), registry: tunnelTransport(dial, registryAnswerWait)}
}

func (t *sessionTransport) RoundTrip(request *http.Request) (*http.Response, error) {
	if strings.HasPrefix(request.URL.Path, registryPrefix) {
		return t.registry.RoundTrip(request)
	}
	return t.agent.RoundTrip(request)
}

func (t *sessionTransport) CloseIdleConnections() {
	t.agent.CloseIdleConnections()
	t.registry.CloseIdleConnections()
}

func tunnelTransport(dial func(context.Context) (net.Conn, error), answerWait time.Duration) *http.Transport {
	return &http.Transport{
		Proxy: nil,
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return dial(ctx)
		},
		ForceAttemptHTTP2:     false,
		MaxIdleConns:          100,
		MaxIdleConnsPerHost:   20,
		IdleConnTimeout:       90 * time.Second,
		ResponseHeaderTimeout: answerWait,
	}
}

func validGatewayAuthorization(value, gatewayKey string) bool {
	want := "Bearer " + gatewayKey
	if len(value) != len(want) {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(value), []byte(want)) == 1
}

func stripInternalHeaders(header http.Header) {
	header.Del(gatewayKeyHeader)
}
