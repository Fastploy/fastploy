package server

import (
	"net/http"
	"strconv"
	"time"

	"github.com/fastploy/fastploy/proxy/internal/config"
	"github.com/fastploy/fastploy/proxy/internal/metrics"
	"github.com/fastploy/fastploy/proxy/internal/middleware"
	"github.com/fastploy/fastploy/proxy/internal/pages"
)

const (
	B  int64 = 1
	KB       = B << 10
	MB       = KB << 10
	GB       = MB << 10
)

const (
	MaxIdleConnsPerHost = 100
	ProxyBufferSize     = 32 * KB

	DefaultReadHeaderTimeout = time.Second * 10
	DefaultIdleTimeout       = time.Second * 60
	// DefaultRequestBodyTimeout lets a slow client take ten minutes to send its request: one minute cut off large
	// uploads from slow connections.
	DefaultRequestBodyTimeout = time.Second * 600

	DefaultMaxMemoryBufferSize = 1 * MB
)

// Service is one route: a hostname and path prefix, its traffic rules and its targets.
type Service struct {
	route         config.Route
	targetOptions TargetOptions
	lb            *LoadBalancer
	traffic       *middleware.Traffic
	handler       http.Handler
	metrics       *metrics.Metrics
}

func newService(route config.Route, targetOptions TargetOptions, lb *LoadBalancer, traffic *middleware.Traffic, tracker *metrics.Metrics, httpsPort int) *Service {
	s := &Service{
		route:         route,
		targetOptions: targetOptions,
		lb:            lb,
		traffic:       traffic,
		metrics:       tracker,
	}

	// The order a request meets them: who sends it, then the redirect to HTTPS, then the App's protection, so a
	// password or login cookie never travels in clear text, then the security headers.
	var handler http.Handler = lb
	if route.Stopped {
		handler = stoppedPage
	}
	handler = traffic.Headers(handler)
	handler = middleware.Protect(route.Protection, handler)
	handler = redirectToHTTPS(httpsPort, handler)
	handler = traffic.Visitor(handler, func(r *http.Request, status int) {
		tracker.TrackRefused(route.AppID, route.ID, status)
		LoggingRequestContext(r).ProxyAnswered = true
	})
	s.handler = handler

	return s
}

// stoppedPage answers for an App its owner stopped. Unlike a route whose Replicas are all unready, waiting changes
// nothing, so the page says why instead of asking the visitor to try again.
var stoppedPage = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
	pages.SetErrorResponse(w, r, http.StatusServiceUnavailable, pages.Unavailable{Stopped: true})
})

// targetOptionsFor is what a route asks of its targets.
func targetOptionsFor(route config.Route, sourceAddress string) TargetOptions {
	maxMemory := route.Buffering.MaxMemory
	if maxMemory <= 0 {
		maxMemory = DefaultMaxMemoryBufferSize
	}
	return TargetOptions{
		HealthCheckConfig: HealthCheckConfig{
			Path:     route.HealthCheck.Path,
			Port:     route.HealthCheck.Port,
			Host:     route.HealthCheck.Host,
			Interval: route.HealthCheck.Interval.Or(config.DefaultHealthInterval),
			Timeout:  route.HealthCheck.Timeout.Or(config.DefaultHealthCheckTimeout),
		},
		ResponseTimeout:     route.ResponseTimeout.Or(config.DefaultResponseTimeout),
		BufferRequests:      route.Buffering.Requests,
		BufferResponses:     route.Buffering.Responses,
		MaxMemoryBufferSize: maxMemory,
		MaxRequestBodySize:  route.Buffering.MaxRequestBody,
		MaxResponseBodySize: route.Buffering.MaxResponseBody,
		SourceAddress:       sourceAddress,
	}
}

func (s *Service) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	logging := LoggingRequestContext(r)
	logging.AppID = s.route.AppID
	logging.RouteID = s.route.ID

	s.metrics.AddInflightRequest(s.route.AppID, s.route.ID)
	defer s.metrics.SubtractInflightRequest(s.route.AppID, s.route.ID)

	s.handler.ServeHTTP(w, r)
}

// redirectToHTTPS answers every plain HTTP request with a redirect to HTTPS, one from Cloudflare that says it was
// HTTPS included: nothing travels in clear text between Cloudflare and the Server.
func redirectToHTTPS(httpsPort int, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.TLS != nil {
			next.ServeHTTP(w, r)
			return
		}

		host := RequestHost(r)
		if httpsPort != 0 && httpsPort != 443 {
			host += ":" + strconv.Itoa(httpsPort)
		}

		status := http.StatusMovedPermanently
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			// A permanent redirect that keeps the method and body.
			status = http.StatusPermanentRedirect
		}
		LoggingRequestContext(r).ProxyAnswered = true
		http.Redirect(w, r, "https://"+host+r.URL.RequestURI(), status)
	})
}
