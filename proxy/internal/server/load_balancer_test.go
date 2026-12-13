package server

import (
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/fastploy/fastploy/proxy/internal/metrics"
)

func TestTargetList_NewTargetListIllegalNames(t *testing.T) {
	_, err := NewTargetList([]string{"", "_", "/"}, TargetOptions{})
	assert.ErrorIs(t, err, ErrorInvalidHostPattern)
}

func TestTargetList_Names(t *testing.T) {
	tl, err := NewTargetList([]string{"one:80", "two:80", "three:80"}, TargetOptions{})
	require.NoError(t, err)

	assert.Equal(t, []string{"one:80", "two:80", "three:80"}, tl.Names())
}

func TestLoadBalancer_WaitUntilHealthy(t *testing.T) {
	lb := testLoadBalancerWithHandlers(t,
		func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(http.StatusInternalServerError)
		},
		func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(http.StatusOK)
		},
	)
	require.ErrorIs(t, lb.WaitUntilHealthy(lb.Targets(), time.Millisecond*50), ErrorTargetFailedToBecomeHealthy)
	require.NoError(t, lb.WaitUntilHealthy(lb.Targets()[1:], time.Second))

	lb = testLoadBalancerWithHandlers(t,
		func(w http.ResponseWriter, r *http.Request) {},
		func(w http.ResponseWriter, r *http.Request) {},
	)
	require.NoError(t, lb.WaitUntilHealthy(lb.Targets(), time.Second))
}

func TestLoadBalancer_SpreadsOverHealthyTargets(t *testing.T) {
	lb := testLoadBalancerWithHandlers(t,
		func(w http.ResponseWriter, r *http.Request) {
			w.Write([]byte("one"))
		},
		func(w http.ResponseWriter, r *http.Request) {
			w.Write([]byte("two"))
		},
	)
	require.NoError(t, lb.WaitUntilHealthy(lb.Targets(), time.Second))

	// Every other request is a page's asset: the pages alone still reach both targets.
	pages := map[string]int{}
	for range 60 {
		for _, path := range []string{"/", "/favicon.ico"} {
			w := httptest.NewRecorder()
			lb.ServeHTTP(w, httptest.NewRequest("GET", path, nil))
			assert.Equal(t, http.StatusOK, w.Code)
			if path == "/" {
				pages[w.Body.String()]++
			}
		}
	}

	assert.Greater(t, pages["one"], 0)
	assert.Greater(t, pages["two"], 0)
}

func TestLoadBalancer_SkipsTargetsThatAreNotHealthy(t *testing.T) {
	lb := testLoadBalancerWithHandlers(t,
		func(w http.ResponseWriter, r *http.Request) {
			if strings.HasPrefix(r.URL.Path, "/up") {
				w.WriteHeader(http.StatusServiceUnavailable)
				return
			}
			w.Write([]byte("adding"))
		},
		func(w http.ResponseWriter, r *http.Request) {
			w.Write([]byte("healthy"))
		},
	)
	require.NoError(t, lb.WaitUntilHealthy(lb.Targets()[1:], time.Second))

	for range 4 {
		w := httptest.NewRecorder()
		lb.ServeHTTP(w, httptest.NewRequest("GET", "/", nil))
		assert.Equal(t, "healthy", w.Body.String())
	}
}

func TestLoadBalancer_NoTargets(t *testing.T) {
	lb := NewLoadBalancer(TargetList{})

	w := httptest.NewRecorder()
	lb.ServeHTTP(w, httptest.NewRequest("GET", "/", nil))
	assert.Equal(t, http.StatusServiceUnavailable, w.Code)
}

func TestLoadBalancer_FallsBackToTargetsThatWereHealthy(t *testing.T) {
	lb := testLoadBalancerWithHandlers(t, func(w http.ResponseWriter, r *http.Request) {
		w.Write([]byte("still answering"))
	})
	lb.Dispose()
	lb.Targets()[0].updateState(TargetStateUnhealthy)

	w := httptest.NewRecorder()
	lb.ServeHTTP(w, httptest.NewRequest("GET", "/", nil))
	assert.Equal(t, "still answering", w.Body.String())
}

func TestLoadBalancer_RetriesAGetThatAStoppedTargetRefused(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err)
	stopped := listener.Addr().String()
	listener.Close()

	_, running := testBackendWithHandler(t, func(w http.ResponseWriter, r *http.Request) {
		w.Write([]byte("ok"))
	})

	tl, err := NewTargetList([]string{stopped, running}, TargetOptions{HealthCheckConfig: HealthCheckConfig{Interval: time.Hour, Timeout: time.Second}})
	require.NoError(t, err)
	lb := &LoadBalancer{all: tl}
	lb.MarkAllHealthy()

	for range 4 {
		w := httptest.NewRecorder()
		lb.ServeHTTP(w, httptest.NewRequest("GET", "/", nil))
		assert.Equal(t, http.StatusOK, w.Code)
		assert.Equal(t, "ok", w.Body.String())
	}

	// A POST is never sent twice.
	tl[0].updateState(TargetStateHealthy)
	tl[1].updateState(TargetStateUnhealthy)
	w := httptest.NewRecorder()
	lb.ServeHTTP(w, httptest.NewRequest("POST", "/", strings.NewReader("body")))
	assert.Equal(t, http.StatusBadGateway, w.Code)
}

func testLoadBalancerWithHandlers(t *testing.T, handlers ...http.HandlerFunc) *LoadBalancer {
	targets := []string{}
	for _, h := range handlers {
		_, address := testBackendWithHandler(t, h)
		targets = append(targets, address)
	}

	tl, err := NewTargetList(targets, defaultTargetOptions)
	require.NoError(t, err)

	lb := NewLoadBalancer(tl)
	t.Cleanup(lb.Dispose)

	return lb
}

func TestRouter_ReroutesARequestThatFoundAReplacedBalancer(t *testing.T) {
	release := make(chan struct{})
	_, old := testBackendWithHandler(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/slow" {
			<-release
		}
		w.Write([]byte("old"))
	})
	// Before the backend's own cleanup, which waits for its handlers.
	t.Cleanup(func() { close(release) })
	_, next := testBackendWithHandler(t, func(w http.ResponseWriter, r *http.Request) { w.Write([]byte("new")) })

	router := NewRouter(metrics.New(), 443)
	router.Commit(router.Prepare(document("r1", route("web", "app.example.com", old)), router.Certificates(), true))
	stale := router.services

	// A slow request keeps the old target draining once it leaves.
	go router.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, "https://app.example.com/slow", nil))
	require.Eventually(t, func() bool { return len(stale.Get("web").lb.Targets()[0].pendingRequestsToCancel()) == 1 },
		5*time.Second, 10*time.Millisecond)

	plan := router.Prepare(document("r2", route("web", "app.example.com", next)), router.Certificates(), true)
	router.Commit(plan)
	// The removed target drains; a request that still holds the old balancer meets only a leaving target.
	waitForState(t, plan.removed[0], TargetStateDraining)

	req, state := withReroute(httptest.NewRequest(http.MethodGet, "https://app.example.com/", nil))
	w := httptest.NewRecorder()
	service, _ := stale.ServiceForRequest(req)
	service.ServeHTTP(w, req)
	require.True(t, state.asked, "the old balancer hands the request back")

	w = httptest.NewRecorder()
	router.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "https://app.example.com/", nil))
	assert.Equal(t, "new", w.Body.String())
}
