// Package metrics counts what the proxy serves, per App and route, on a listener bound to localhost for the Agent:
// Prometheus text at /metrics, and at /stats each App's request rate, latency percentiles and open requests over
// the last minute, which autoscaling reads beside CPU and memory, and its totals since the proxy started, which the
// control plane's usage sampler compares from one reading to the next.
package metrics

import (
	"encoding/json"
	"net/http"
	"strconv"
	"time"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/collectors"
	"github.com/prometheus/client_golang/prometheus/promhttp"
)

// LatencyBuckets run from 5 ms to 60 s, fine enough for an App's 95th percentile.
var LatencyBuckets = [...]float64{
	0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.15, 0.2, 0.3, 0.4, 0.5, 0.75, 1, 1.5, 2, 3, 5, 7.5, 10, 15, 30, 60,
}

// Metrics is one process's counters.
type Metrics struct {
	registry         *prometheus.Registry
	httpRequests     *prometheus.CounterVec
	httpDuration     *prometheus.HistogramVec
	inflightRequests *prometheus.GaugeVec
	refusedRequests  *prometheus.CounterVec
	blockedRequests  prometheus.Counter
	tcpConnections   *prometheus.CounterVec
	tcpOpen          *prometheus.GaugeVec
	windows          *windows
}

func New() *Metrics {
	labels := []string{"app_id", "route_id"}
	m := &Metrics{
		registry: prometheus.NewRegistry(),
		httpRequests: prometheus.NewCounterVec(prometheus.CounterOpts{
			Namespace: "fastploy", Subsystem: "proxy", Name: "http_requests_total",
			Help: "HTTP requests served, by App, route, method and status.",
		}, append(labels, "method", "status")),
		httpDuration: prometheus.NewHistogramVec(prometheus.HistogramOpts{
			Namespace: "fastploy", Subsystem: "proxy", Name: "http_request_duration_seconds",
			Help: "Duration of HTTP requests, by App and route.", Buckets: LatencyBuckets[:],
		}, labels),
		inflightRequests: prometheus.NewGaugeVec(prometheus.GaugeOpts{
			Namespace: "fastploy", Subsystem: "proxy", Name: "http_in_flight_requests",
			Help: "Open HTTP requests, WebSockets included, by App and route.",
		}, labels),
		refusedRequests: prometheus.NewCounterVec(prometheus.CounterOpts{
			Namespace: "fastploy", Subsystem: "proxy", Name: "http_refused_requests_total",
			Help: "Requests an App's traffic protection refused, by App, route and status.",
		}, append(labels, "status")),
		blockedRequests: prometheus.NewCounter(prometheus.CounterOpts{
			Namespace: "fastploy", Subsystem: "proxy", Name: "http_blocked_requests_total",
			Help: "Requests from Cloudflare refused by the Compute's blocked countries and addresses.",
		}),
		tcpConnections: prometheus.NewCounterVec(prometheus.CounterOpts{
			Namespace: "fastploy", Subsystem: "proxy", Name: "tcp_connections_total",
			Help: "TCP connections accepted for public databases, by App and route.",
		}, labels),
		tcpOpen: prometheus.NewGaugeVec(prometheus.GaugeOpts{
			Namespace: "fastploy", Subsystem: "proxy", Name: "tcp_open_connections",
			Help: "Open TCP connections to public databases, by App and route.",
		}, labels),
		windows: newWindows(time.Now),
	}
	m.registry.MustRegister(
		m.httpRequests, m.httpDuration, m.inflightRequests, m.refusedRequests, m.blockedRequests,
		m.tcpConnections, m.tcpOpen,
		collectors.NewGoCollector(), collectors.NewProcessCollector(collectors.ProcessCollectorOpts{}),
	)
	return m
}

// Handler serves /metrics and /stats.
func (m *Metrics) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.Handle("GET /metrics", promhttp.HandlerFor(m.registry, promhttp.HandlerOpts{}))
	mux.HandleFunc("GET /stats", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(StatsDocument{StartedAt: m.windows.startedAt, LatencyBuckets: LatencyBuckets[:],
			Apps: m.windows.snapshot()})
	})
	return mux
}

// AppStats is one App's traffic over the last minute, and its totals since the proxy started.
type AppStats = appSnapshot

// StatsDocument is what /stats answers (agent/protocol/v1/testdata/proxy.stats.json): when this proxy process started,
// which its totals count from, the latency buckets' upper bounds in seconds, and each App's figures.
type StatsDocument struct {
	StartedAt      time.Time           `json:"startedAt"`
	LatencyBuckets []float64           `json:"latencyBuckets"`
	Apps           map[string]AppStats `json:"apps"`
}

// Stats is every App's traffic over the last minute.
func (m *Metrics) Stats() map[string]AppStats {
	return m.windows.snapshot()
}

// TrackRequest counts a finished request. The per-App figures leave out one the proxy answered itself (a refusal of
// the App's traffic protection, which TrackRefused counts, or the redirect to HTTPS) and a WebSocket (101), whose
// duration is how long the visitor stayed.
func (m *Metrics) TrackRequest(appID, routeID, method string, status int, duration time.Duration, proxyAnswered bool) {
	m.httpRequests.WithLabelValues(appID, routeID, normalizeMethod(method), strconv.Itoa(status)).Inc()
	m.httpDuration.WithLabelValues(appID, routeID).Observe(duration.Seconds())
	if appID != "" && !proxyAnswered && status != http.StatusSwitchingProtocols {
		m.windows.observe(appID, status, duration)
	}
}

func (m *Metrics) AddInflightRequest(appID, routeID string) {
	m.inflightRequests.WithLabelValues(appID, routeID).Inc()
	m.windows.inflight(appID, 1)
}

func (m *Metrics) SubtractInflightRequest(appID, routeID string) {
	m.inflightRequests.WithLabelValues(appID, routeID).Dec()
	m.windows.inflight(appID, -1)
}

func (m *Metrics) TrackRefused(appID, routeID string, status int) {
	m.refusedRequests.WithLabelValues(appID, routeID, strconv.Itoa(status)).Inc()
	m.windows.refused(appID, status)
}

func (m *Metrics) TrackBlocked() {
	m.blockedRequests.Inc()
}

// TrackConnection counts a TCP connection and returns the function that ends it.
func (m *Metrics) TrackConnection(appID, routeID string) func() {
	m.tcpConnections.WithLabelValues(appID, routeID).Inc()
	open := m.tcpOpen.WithLabelValues(appID, routeID)
	open.Inc()
	return open.Dec
}

func normalizeMethod(method string) string {
	switch method {
	case http.MethodGet, http.MethodHead, http.MethodPost,
		http.MethodPut, http.MethodPatch, http.MethodDelete,
		http.MethodConnect, http.MethodOptions, http.MethodTrace:
		return method
	default:
		return "OTHER"
	}
}
