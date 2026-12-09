package metrics

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestNormalizeMethod(t *testing.T) {
	assert.Equal(t, "GET", normalizeMethod("GET"))
	assert.Equal(t, "POST", normalizeMethod("POST"))
	assert.Equal(t, "PATCH", normalizeMethod("PATCH"))

	assert.Equal(t, "OTHER", normalizeMethod("CUSTOM"))
	assert.Equal(t, "OTHER", normalizeMethod("OTHER"))
	assert.Equal(t, "OTHER", normalizeMethod(""))
}

func TestWindowsReportRateAndPercentilesPerApp(t *testing.T) {
	now := time.Unix(1_000_000, 0)
	w := newWindows(func() time.Time { return now })

	// 90 fast requests and 10 slow ones over two seconds.
	for i := range 100 {
		duration := 20 * time.Millisecond
		if i >= 90 {
			duration = 2 * time.Second
		}
		w.observe("app-1", http.StatusOK, duration)
		if i == 50 {
			now = now.Add(time.Second)
		}
	}
	w.inflight("app-1", 3)
	w.inflight("app-1", -1)

	stats := w.snapshot()["app-1"]
	assert.Equal(t, uint64(100), stats.Requests)
	assert.InDelta(t, 100.0/60, stats.RatePerSecond, 0.001)
	assert.Greater(t, stats.P50, 0.01)
	assert.LessOrEqual(t, stats.P50, 0.025)
	assert.Greater(t, stats.P95, 1.5)
	assert.LessOrEqual(t, stats.P95, 2.0)
	assert.Equal(t, int64(2), stats.InFlight)

	// A minute later, with nothing open, the last minute is empty and the totals since the start stay.
	now = now.Add(61 * time.Second)
	w.inflight("app-1", -2)
	quiet := w.snapshot()["app-1"]
	assert.Equal(t, uint64(0), quiet.Requests)
	assert.Equal(t, uint64(100), quiet.Totals.Requests)
	assert.Equal(t, uint64(100), quiet.Totals.Responses["2xx"])
}

func TestTotalsCountWhatTheAppAnsweredSinceTheStart(t *testing.T) {
	m := New()
	m.TrackRequest("app-1", "route-1", "GET", 200, 20*time.Millisecond, false)
	m.TrackRequest("app-1", "route-1", "GET", 302, 30*time.Millisecond, false)
	m.TrackRequest("app-1", "route-1", "POST", 404, 4*time.Millisecond, false)
	m.TrackRequest("app-1", "route-1", "GET", 503, 90*time.Second, false)
	// A refusal counts only as one; a WebSocket's duration is how long its visitor stayed.
	m.TrackRefused("app-1", "route-1", http.StatusTooManyRequests)
	m.TrackRequest("app-1", "route-1", "GET", http.StatusTooManyRequests, time.Millisecond, true)
	m.TrackRequest("app-1", "route-1", "GET", http.StatusSwitchingProtocols, time.Hour, false)
	m.TrackRequest("", "", "GET", 404, time.Millisecond, false)

	totals := m.Stats()["app-1"].Totals
	assert.Equal(t, uint64(4), totals.Requests)
	assert.Equal(t, map[string]uint64{"2xx": 1, "3xx": 1, "4xx": 1, "5xx": 1}, totals.Responses)
	assert.InDelta(t, 90.054, totals.DurationSeconds, 0.0001)
	require.Len(t, totals.Buckets, len(LatencyBuckets)+1)
	assert.Equal(t, uint64(1), totals.Buckets[0], "4 ms")
	assert.Equal(t, uint64(1), totals.Buckets[2], "20 ms")
	assert.Equal(t, uint64(1), totals.Buckets[len(LatencyBuckets)], "past the last bound")
	assert.Equal(t, uint64(1), totals.RateLimited)
	assert.Equal(t, uint64(4), m.Stats()["app-1"].Requests)
	assert.NotContains(t, m.Stats(), "")
}

func TestHandlerServesPrometheusAndStats(t *testing.T) {
	m := New()
	m.AddInflightRequest("app-1", "route-1")
	m.TrackRequest("app-1", "route-1", "GET", 200, 30*time.Millisecond, false)
	assert.Equal(t, uint64(1), m.Stats()["app-1"].Requests)
	m.TrackRefused("app-1", "route-1", 429)
	m.TrackBlocked()
	m.TrackConnection("db-1", "tcp-1")()

	server := httptest.NewServer(m.Handler())
	t.Cleanup(server.Close)

	resp, err := http.Get(server.URL + "/metrics")
	require.NoError(t, err)
	data, err := io.ReadAll(resp.Body)
	resp.Body.Close()
	require.NoError(t, err)
	body := string(data)
	assert.Contains(t, body, `fastploy_proxy_http_requests_total{app_id="app-1",method="GET",route_id="route-1",status="200"} 1`)
	assert.Contains(t, body, `fastploy_proxy_http_in_flight_requests{app_id="app-1",route_id="route-1"} 1`)
	assert.Contains(t, body, `fastploy_proxy_http_refused_requests_total{app_id="app-1",route_id="route-1",status="429"} 1`)
	assert.Contains(t, body, `fastploy_proxy_http_blocked_requests_total 1`)
	assert.Contains(t, body, `fastploy_proxy_tcp_open_connections{app_id="db-1",route_id="tcp-1"} 0`)

	resp, err = http.Get(server.URL + "/stats")
	require.NoError(t, err)
	var stats StatsDocument
	require.NoError(t, json.NewDecoder(resp.Body).Decode(&stats))
	assert.WithinDuration(t, time.Now(), stats.StartedAt, time.Minute)
	assert.Equal(t, uint64(1), stats.Apps["app-1"].Requests)
	assert.Equal(t, int64(1), stats.Apps["app-1"].InFlight)
	assert.Equal(t, uint64(1), stats.Apps["app-1"].RateLimited)
	assert.Equal(t, uint64(0), stats.Apps["app-1"].Blocked)
}

func TestWindowsCountRefusalsPerApp(t *testing.T) {
	now := time.Unix(1_000_000, 0)
	w := newWindows(func() time.Time { return now })

	w.refused("app-1", http.StatusTooManyRequests)
	w.refused("app-1", http.StatusTooManyRequests)
	now = now.Add(time.Second)
	w.refused("app-1", http.StatusForbidden)
	w.refused("", http.StatusForbidden)

	// An App only refused requests still shows, so Monitoring sees an attack the App never answered.
	stats := w.snapshot()["app-1"]
	assert.Equal(t, uint64(0), stats.Requests)
	assert.Equal(t, uint64(2), stats.RateLimited)
	assert.Equal(t, uint64(1), stats.Blocked)
	assert.Len(t, w.snapshot(), 1)

	now = now.Add(61 * time.Second)
	quiet := w.snapshot()["app-1"]
	assert.Equal(t, uint64(0), quiet.RateLimited)
	assert.Equal(t, uint64(2), quiet.Totals.RateLimited)
	assert.Equal(t, uint64(1), quiet.Totals.Blocked)
}

// The Agent passes /stats on as GET /v1/proxy/stats: the protocol's fixture is a document of this shape, field for
// field, so the control plane's schema and this proxy cannot drift apart.
func TestStatsDocumentIsTheProtocolsFixture(t *testing.T) {
	data, err := os.ReadFile("../../../agent/protocol/v1/testdata/proxy.stats.json")
	require.NoError(t, err)
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	var document StatsDocument
	require.NoError(t, decoder.Decode(&document))
	encoded, err := json.Marshal(document)
	require.NoError(t, err)
	var compact bytes.Buffer
	require.NoError(t, json.Compact(&compact, data))
	assert.JSONEq(t, compact.String(), string(encoded))
	assert.Equal(t, LatencyBuckets[:], document.LatencyBuckets)
	for _, app := range document.Apps {
		assert.Len(t, app.Totals.Buckets, len(LatencyBuckets)+1)
	}
}
