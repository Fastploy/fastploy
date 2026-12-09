package server

import (
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

var (
	defaultHealthCheckConfig = HealthCheckConfig{Path: "/up", Interval: time.Second, Timeout: time.Second * 5}
	defaultTargetOptions     = TargetOptions{HealthCheckConfig: defaultHealthCheckConfig, ResponseTimeout: time.Second * 30}
)

func testTarget(t testing.TB, handler http.HandlerFunc) *Target {
	t.Helper()

	return testTargetWithOptions(t, defaultTargetOptions, handler)
}

func testTargetWithOptions(t testing.TB, targetOptions TargetOptions, handler http.HandlerFunc) *Target {
	t.Helper()

	_, targetURL := testBackendWithHandler(t, handler)

	target, err := NewTarget(targetURL, targetOptions)
	require.NoError(t, err)
	t.Cleanup(target.StopHealthChecks)
	return target
}

func testBackendWithHandler(t testing.TB, handler http.HandlerFunc) (*httptest.Server, string) {
	t.Helper()

	server := httptest.NewServer(handler)
	t.Cleanup(server.Close)

	serverURL, err := url.Parse(server.URL)
	require.NoError(t, err)

	return server, serverURL.Host
}

func testServeRequestWithTarget(t *testing.T, target *Target, w http.ResponseWriter, r *http.Request) {
	r, err := target.StartRequest(r)
	require.NoError(t, err)
	target.SendRequest(w, r, false)
}

func waitForState(t testing.TB, target *Target, state TargetState) {
	t.Helper()

	require.Eventually(t, func() bool { return target.State() == state }, 5*time.Second, 10*time.Millisecond,
		"target %s never became %s", target.Address(), state)
}
