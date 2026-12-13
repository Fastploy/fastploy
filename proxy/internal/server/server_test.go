package server

import (
	"bufio"
	"crypto/tls"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"os"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/fastploy/fastploy/proxy/internal/config"
	"github.com/fastploy/fastploy/proxy/internal/metrics"
)

func TestServer_RoutesByHostAndPathOverHTTPS(t *testing.T) {
	p := startTestProxy(t)
	_, web := backend(t, "web")
	_, api := backend(t, "api")

	apiRoute := route("api", "app.example.com", api)
	apiRoute.PathPrefix = "/api"
	doc := document("r1", route("web", "app.example.com", web), apiRoute)
	doc.Certificates = []config.Certificate{p.cert("c1", "app.example.com")}
	p.mustApply(doc)

	resp, body := p.get("https://app.example.com/")
	assert.Equal(t, http.StatusOK, resp.StatusCode)
	assert.Equal(t, "web 127.0.0.1", body)
	assert.Equal(t, "app.example.com", resp.TLS.PeerCertificates[0].DNSNames[0])

	_, body = p.get("https://app.example.com/api/users")
	assert.Equal(t, "api 127.0.0.1", body)

	resp, _ = p.get("https://app.example.com/missing", "Host", "other.example.com")
	assert.Equal(t, http.StatusOK, resp.StatusCode, "the Host header picks the route")

	status := p.status()
	assert.Equal(t, "r1", status.Revision)
	require.Len(t, status.Routes, 2)
	assert.True(t, status.Routes[0].Secured)
	assert.Equal(t, "healthy", status.Routes[0].Targets[0].State)
}

func TestServer_StoppedAppSaysItIsStopped(t *testing.T) {
	p := startTestProxy(t)
	_, web := backend(t, "web")
	stopped := route("web", "app.example.com")
	stopped.Stopped = true
	waiting := route("api", "api.example.com")
	doc := document("r1", stopped, waiting)
	doc.Certificates = []config.Certificate{p.cert("c1", "*.example.com")}
	p.mustApply(doc)

	resp, body := p.get("https://app.example.com/")
	assert.Equal(t, http.StatusServiceUnavailable, resp.StatusCode)
	assert.Contains(t, body, "This App is stopped.")
	assert.Contains(t, body, "Its owner can start it again in Fastploy.")

	// An App with no ready Replica yet, as while it deploys, may answer in a moment.
	resp, body = p.get("https://api.example.com/")
	assert.Equal(t, http.StatusServiceUnavailable, resp.StatusCode)
	assert.Contains(t, body, "Try again in a moment.")
	assert.NotContains(t, body, "stopped")

	started := document("r2", route("web", "app.example.com", web), waiting)
	started.Certificates = doc.Certificates
	p.mustApply(started)
	resp, body = p.get("https://app.example.com/")
	assert.Equal(t, http.StatusOK, resp.StatusCode)
	assert.Equal(t, "web 127.0.0.1", body)
}

func TestServer_UnknownHostIs404(t *testing.T) {
	p := startTestProxy(t)
	_, web := backend(t, "web")
	doc := document("r1", route("web", "app.example.com", web))
	doc.Certificates = []config.Certificate{p.cert("c1", "*.example.com")}
	p.mustApply(doc)

	resp, _ := p.get("https://nothing.example.com/")
	assert.Equal(t, http.StatusNotFound, resp.StatusCode)
}

func TestServer_Port80AlwaysRedirectsToHTTPS(t *testing.T) {
	p := startTestProxy(t)
	_, web := backend(t, "web")
	doc := document("r1", route("web", "app.example.com", web))
	doc.TrustedProxies.Cloudflare = []string{"127.0.0.0/8"}
	p.mustApply(doc)

	resp, _ := p.get("http://app.example.com/path?q=1")
	assert.Equal(t, http.StatusMovedPermanently, resp.StatusCode)
	_, httpsPort, _ := net.SplitHostPort(p.httpsAddr)
	assert.Equal(t, "https://app.example.com:"+httpsPort+"/path?q=1", resp.Header.Get("Location"))

	// Cloudflare's Flexible mode says the visitor used HTTPS; the request still travelled in clear text.
	resp, _ = p.get("http://app.example.com/", "X-Forwarded-Proto", "https", "Cf-Visitor", `{"scheme":"https"}`)
	assert.Equal(t, http.StatusMovedPermanently, resp.StatusCode)

	resp, _ = p.do(http.MethodPost, "http://app.example.com/form")
	assert.Equal(t, http.StatusPermanentRedirect, resp.StatusCode)

	resp, _ = p.get("http://unknown.example.com/")
	assert.Equal(t, http.StatusNotFound, resp.StatusCode)
}

func TestServer_HostnameWithoutItsCertificateIsNotServed(t *testing.T) {
	p := startTestProxy(t)
	_, web := backend(t, "web")
	doc := document("r1", route("web", "app.example.com", web), route("shop", "shop.customer.com", web))
	doc.Certificates = []config.Certificate{p.cert("compute", "*.c1.fastploy.app"), p.cert("c1", "app.example.com")}
	doc.DefaultCertificate = "compute"
	p.mustApply(doc)

	handshake := func(serverName string) (*tls.Conn, error) {
		return tls.Dial("tcp", p.httpsAddr, &tls.Config{ServerName: serverName, InsecureSkipVerify: true, NextProtos: []string{"http/1.1"}})
	}

	_, err := handshake("shop.customer.com")
	assert.Error(t, err, "Cloudflare must never meet another name's certificate")

	conn, err := handshake("unknown.org")
	require.NoError(t, err)
	assert.Equal(t, "*.c1.fastploy.app", conn.ConnectionState().PeerCertificates[0].DNSNames[0])
	assert.Equal(t, uint16(tls.VersionTLS13), conn.ConnectionState().Version)
	conn.Close()

	_, err = tls.Dial("tcp", p.httpsAddr, &tls.Config{ServerName: "app.example.com", InsecureSkipVerify: true, MaxVersion: tls.VersionTLS11})
	assert.Error(t, err, "TLS 1.2 is the oldest version served")

	assert.False(t, p.status().Routes[0].Secured, "shop sorts first and reads Securing")
}

func TestServer_RefusesInvalidDocumentsAndKeepsServing(t *testing.T) {
	p := startTestProxy(t)
	_, web := backend(t, "web")
	doc := document("r1", route("web", "app.example.com", web))
	doc.Certificates = []config.Certificate{p.cert("c1", "app.example.com")}
	p.mustApply(doc)

	status, body := p.apply(map[string]any{"revision": ""})
	assert.Equal(t, http.StatusBadRequest, status)
	assert.Contains(t, body, "revision is required")

	broken := document("r2", route("web", "app.example.com", web))
	broken.Certificates = []config.Certificate{{ID: "gone", CertFile: "/nonexistent.crt", KeyFile: "/nonexistent.key"}}
	status, body = p.apply(broken)
	assert.Equal(t, http.StatusConflict, status)
	assert.Contains(t, body, `certificate \"gone\"`)

	assert.Equal(t, "r1", p.status().Revision)
	resp, _ := p.get("https://app.example.com/")
	assert.Equal(t, http.StatusOK, resp.StatusCode)

	resp, err := p.control.Get("http://proxy/config")
	require.NoError(t, err)
	var saved config.Document
	require.NoError(t, json.NewDecoder(resp.Body).Decode(&saved))
	resp.Body.Close()
	assert.Equal(t, "r1", saved.Revision)
}

func TestServer_RestartsFromSavedStateWithoutTheControlPlane(t *testing.T) {
	p := startTestProxy(t)
	_, web := backend(t, "web")
	doc := document("r1", route("web", "app.example.com", web))
	doc.Certificates = []config.Certificate{p.cert("c1", "app.example.com")}
	p.mustApply(doc)
	p.server.Shutdown()

	cfg := p.config
	cfg.ControlSocket = shortSocketPath(t)
	restarted := startTestProxyWithConfig(t, cfg, p.certDir)

	assert.Equal(t, "r1", restarted.status().Revision)
	resp, body := restarted.get("https://app.example.com/")
	assert.Equal(t, http.StatusOK, resp.StatusCode)
	assert.Equal(t, "web 127.0.0.1", body)
}

func TestServer_FirstBootWithoutStateServesNothing(t *testing.T) {
	p := startTestProxy(t)
	assert.Equal(t, "", p.status().Revision)
	resp, err := p.control.Get("http://proxy/config")
	require.NoError(t, err)
	resp.Body.Close()
	assert.Equal(t, http.StatusNotFound, resp.StatusCode)

	resp, _ = p.get("http://app.example.com/")
	assert.Equal(t, http.StatusNotFound, resp.StatusCode)
}

func TestServer_HealthGatedSwitch(t *testing.T) {
	p := startTestProxy(t)
	_, old := backend(t, "old")
	doc := document("r1", route("web", "app.example.com", old))
	doc.Certificates = []config.Certificate{p.cert("c1", "app.example.com")}
	p.mustApply(doc)

	// The new Replica is not listening yet when the document arrives.
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err)
	newAddress := listener.Addr().String()
	listener.Close()

	next := document("r2", route("web", "app.example.com", newAddress))
	next.Certificates = doc.Certificates
	applied := make(chan string)
	go func() {
		_, body := p.apply(next)
		applied <- body
	}()

	// Until it passes its health check, requests keep reaching the old one and the apply waits.
	time.Sleep(300 * time.Millisecond)
	_, body := p.get("https://app.example.com/")
	assert.Equal(t, "old 127.0.0.1", body)
	assert.Equal(t, "r1", p.status().Revision)

	listener, err = net.Listen("tcp", newAddress)
	require.NoError(t, err)
	go func() {
		_ = http.Serve(listener, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Write([]byte("new"))
		}))
	}()
	t.Cleanup(func() { listener.Close() })

	select {
	case body := <-applied:
		assert.Contains(t, body, `"revision":"r2"`)
		assert.NotContains(t, body, "unhealthy")
	case <-time.After(5 * time.Second):
		t.Fatal("the apply never finished")
	}
	_, body = p.get("https://app.example.com/")
	assert.Equal(t, "new", body)
}

func TestServer_ApplyReportsTargetsThatNeverBecameHealthy(t *testing.T) {
	p := startTestProxy(t)
	doc := document("r1", route("web", "app.example.com", "127.0.0.1:1"))
	doc.HealthTimeout = config.Duration(200 * time.Millisecond)

	status, body := p.apply(doc)
	assert.Equal(t, http.StatusOK, status)
	assert.Contains(t, body, "target failed to become healthy")
	assert.Equal(t, "adding", p.status().Routes[0].Targets[0].State)
}

func TestServer_KeptTargetsKeepTheirStateAcrossDocuments(t *testing.T) {
	p := startTestProxy(t)
	_, web := backend(t, "web")
	p.mustApply(document("r1", route("web", "app.example.com", web)))
	first := p.server.router.services.Get("web").lb.Targets()[0]

	next := route("web", "app.example.com", web)
	next.Traffic.SecurityHeaders = true
	p.mustApply(document("r2", next))
	assert.Same(t, first, p.server.router.services.Get("web").lb.Targets()[0])

	// New target options make a new target, healthy at once since the Replica was.
	next.Buffering.Requests = true
	p.mustApply(document("r3", next))
	replaced := p.server.router.services.Get("web").lb.Targets()[0]
	assert.NotSame(t, first, replaced)
	assert.Equal(t, TargetStateHealthy, replaced.State())
}

// A visitor whose every page view loads the page and its favicon, over one kept-alive connection, sees each Replica:
// a strict turn would land every page on the same one.
func TestServer_PageViewsWithAnAssetReachEveryReplica(t *testing.T) {
	p := startTestProxy(t)
	_, one := backend(t, "one")
	_, two := backend(t, "two")
	doc := document("r1", route("web", "app.example.com", one, two))
	doc.Certificates = []config.Certificate{p.cert("c1", "app.example.com")}
	p.mustApply(doc)

	client := p.client()
	visit := func(path string) string {
		resp, err := client.Get("https://app.example.com" + path)
		require.NoError(t, err)
		defer resp.Body.Close()
		body, err := io.ReadAll(resp.Body)
		require.NoError(t, err)
		return strings.Fields(string(body))[0]
	}
	pages := map[string]int{}
	for range 60 {
		pages[visit("/")]++
		visit("/favicon.ico")
	}
	assert.Greater(t, pages["one"], 0)
	assert.Greater(t, pages["two"], 0)
}

// A kept route whose Replicas changed, as after a scale out and in, spreads over the targets it has now.
func TestServer_KeptRouteWithOtherTargetsSpreadsOverThem(t *testing.T) {
	p := startTestProxy(t)
	_, one := backend(t, "one")
	_, two := backend(t, "two")
	_, three := backend(t, "three")
	certificates := []config.Certificate{p.cert("c1", "app.example.com")}
	apply := func(revision string, targets ...string) {
		doc := document(revision, route("web", "app.example.com", targets...))
		doc.Certificates = certificates
		p.mustApply(doc)
	}
	reached := func(count int) []string {
		bodies := map[string]bool{}
		for range count {
			_, body := p.get("https://app.example.com/")
			bodies[strings.Fields(body)[0]] = true
		}
		names := []string{}
		for name := range bodies {
			names = append(names, name)
		}
		return names
	}

	apply("r1", one, two, three)
	assert.ElementsMatch(t, []string{"one", "two", "three"}, reached(60))
	apply("r2", one, two)
	assert.ElementsMatch(t, []string{"one", "two"}, reached(40))
	apply("r3", three)
	assert.Equal(t, []string{"three"}, reached(3))
}

func TestServer_RemovedTargetDrainsWebSocketsForTheWindow(t *testing.T) {
	p := startTestProxy(t)
	_, ws := testBackendWithHandler(t, echoWebSocket)
	_, other := backend(t, "other")
	doc := document("r1", route("web", "app.example.com", ws))
	doc.Certificates = []config.Certificate{p.cert("c1", "app.example.com")}
	doc.DrainTimeout = config.Duration(700 * time.Millisecond)
	p.mustApply(doc)

	conn := p.dialWebSocket(t, "wss://app.example.com/socket")

	next := document("r2", route("web", "app.example.com", other))
	next.Certificates = doc.Certificates
	next.DrainTimeout = doc.DrainTimeout
	removedAt := time.Now()
	p.mustApply(next)

	// New requests go to the new target while the WebSocket keeps working on the old one.
	_, body := p.get("https://app.example.com/")
	assert.Equal(t, "other 127.0.0.1", body)
	assertEcho(t, conn, "still open")

	_, _, err := conn.Read(t.Context())
	assert.Error(t, err)
	assert.GreaterOrEqual(t, time.Since(removedAt), 700*time.Millisecond)
}

func TestServer_TrafficRulesAndBlocking(t *testing.T) {
	p := startTestProxy(t)
	_, web := backend(t, "web")

	protected := route("web", "app.example.com", web)
	protected.ThroughCloudflare = true
	protected.Traffic = config.TrafficRules{AllowedAddresses: []string{"203.0.113.0/24"}, SecurityHeaders: true}
	limited := route("api", "api.example.com", web)
	limited.Traffic = config.TrafficRules{Limit: &config.Limit{Average: 1, Period: config.Duration(time.Minute), Burst: 1}}

	doc := document("r1", protected, limited)
	doc.Certificates = []config.Certificate{p.cert("c1", "*.example.com")}
	doc.TrustedProxies.Cloudflare = []string{"127.0.0.0/8"}
	doc.Blocking = config.Blocking{Countries: []string{"KP"}}
	p.mustApply(doc)

	resp, body := p.get("https://app.example.com/", "X-Forwarded-For", "203.0.113.7")
	assert.Equal(t, http.StatusOK, resp.StatusCode)
	assert.Equal(t, "web 203.0.113.7, 127.0.0.1", body)
	assert.Equal(t, "SAMEORIGIN", resp.Header.Get("X-Frame-Options"))

	resp, _ = p.get("https://app.example.com/", "X-Forwarded-For", "203.0.113.7, 198.51.100.1")
	assert.Equal(t, http.StatusForbidden, resp.StatusCode)

	// Visitor checks run on plain HTTP too, before the redirect.
	resp, _ = p.get("http://app.example.com/", "X-Forwarded-For", "198.51.100.1")
	assert.Equal(t, http.StatusForbidden, resp.StatusCode)

	resp, _ = p.get("https://api.example.com/")
	assert.Equal(t, http.StatusOK, resp.StatusCode)
	resp, _ = p.get("https://api.example.com/")
	assert.Equal(t, http.StatusTooManyRequests, resp.StatusCode)
	assert.NotEmpty(t, resp.Header.Get("Retry-After"))

	resp, _ = p.get("https://app.example.com/", "X-Forwarded-For", "203.0.113.7", "Cf-Ipcountry", "kp")
	assert.Equal(t, http.StatusForbidden, resp.StatusCode)
	// Blocking applies on HTTPS only; port 80 only redirects.
	resp, _ = p.get("http://app.example.com/", "X-Forwarded-For", "203.0.113.7", "Cf-Ipcountry", "kp")
	assert.Equal(t, http.StatusMovedPermanently, resp.StatusCode)

	metricsBody := p.metricsBody(t, "/metrics")
	assert.Contains(t, metricsBody, `fastploy_proxy_http_refused_requests_total{app_id="app-web",route_id="web",status="403"} 2`)
	assert.Contains(t, metricsBody, `fastploy_proxy_http_refused_requests_total{app_id="app-api",route_id="api",status="429"} 1`)
	assert.Contains(t, metricsBody, `fastploy_proxy_http_blocked_requests_total 1`)

	// The per-App figures the usage sampler reads count the refusals too.
	var stats struct {
		Apps map[string]metrics.AppStats `json:"apps"`
	}
	require.NoError(t, json.Unmarshal([]byte(p.metricsBody(t, "/stats")), &stats))
	assert.Equal(t, uint64(2), stats.Apps["app-web"].Blocked)
	assert.Equal(t, uint64(1), stats.Apps["app-api"].RateLimited)
	// What the Apps answered leaves out the refusals and the redirect to HTTPS: one request each reached its App.
	assert.Equal(t, uint64(1), stats.Apps["app-web"].Requests)
	assert.Equal(t, uint64(1), stats.Apps["app-web"].Totals.Responses["2xx"])
	assert.Equal(t, uint64(0), stats.Apps["app-web"].Totals.Responses["4xx"])
	assert.Equal(t, uint64(2), stats.Apps["app-web"].Totals.Blocked)
	assert.Equal(t, uint64(1), stats.Apps["app-api"].Totals.Requests)
	assert.Equal(t, uint64(1), stats.Apps["app-api"].Totals.RateLimited)
}

func TestServer_StatsPerAppForAutoscaling(t *testing.T) {
	p := startTestProxy(t)
	_, web := backend(t, "web")
	doc := document("r1", route("web", "app.example.com", web))
	doc.Certificates = []config.Certificate{p.cert("c1", "app.example.com")}
	p.mustApply(doc)

	for range 5 {
		p.get("https://app.example.com/")
	}

	var stats struct {
		Apps map[string]metrics.AppStats `json:"apps"`
	}
	require.NoError(t, json.Unmarshal([]byte(p.metricsBody(t, "/stats")), &stats))
	assert.Equal(t, uint64(5), stats.Apps["app-web"].Requests)
	assert.Greater(t, stats.Apps["app-web"].P95, 0.0)
	assert.Equal(t, int64(0), stats.Apps["app-web"].InFlight)
}

func TestServer_TCPRouteTerminatesTLSAndPassesThePlainStream(t *testing.T) {
	p := startTestProxy(t)
	echo := tcpEcho(t)
	port := freePort(t)

	doc := document("r1")
	doc.Certificates = []config.Certificate{p.cert("compute", "*.db.example.com")}
	doc.TCPRoutes = []config.TCPRoute{
		{ID: "db-1", AppID: "app-db", Port: port, Host: "one.db.example.com", Targets: []config.Target{{Address: echo}}},
		{ID: "db-2", AppID: "app-db2", Port: port, Host: "two.db.example.com", Targets: []config.Target{{Address: echo}}, AllowedAddresses: []string{"203.0.113.0/24"}},
	}
	p.mustApply(doc)
	assert.Equal(t, []int{port}, p.status().TCPPorts)

	address := net.JoinHostPort("127.0.0.1", strconv.Itoa(port))
	conn, err := tls.Dial("tcp", address, &tls.Config{ServerName: "one.db.example.com", InsecureSkipVerify: true})
	require.NoError(t, err)
	assertTCPEcho(t, conn, "ping")
	conn.Close()

	// libpq 17's direct TLS offers only the postgresql protocol.
	conn, err = tls.Dial("tcp", address, &tls.Config{ServerName: "one.db.example.com", InsecureSkipVerify: true, NextProtos: []string{"postgresql"}})
	require.NoError(t, err)
	assert.Equal(t, "postgresql", conn.ConnectionState().NegotiatedProtocol)
	conn.Close()

	// The classic PostgreSQL negotiation: SSLRequest, then 'S', then TLS.
	raw, err := net.Dial("tcp", address)
	require.NoError(t, err)
	_, err = raw.Write([]byte{0, 0, 0, 8, 0x04, 0xd2, 0x16, 0x2f})
	require.NoError(t, err)
	answer := make([]byte, 1)
	_, err = io.ReadFull(raw, answer)
	require.NoError(t, err)
	assert.Equal(t, "S", string(answer))
	pg := tls.Client(raw, &tls.Config{ServerName: "one.db.example.com", InsecureSkipVerify: true})
	assertTCPEcho(t, pg, "startup")
	pg.Close()

	// Allowed addresses refuse other connections before the handshake completes, and unknown names have none.
	_, err = tls.Dial("tcp", address, &tls.Config{ServerName: "two.db.example.com", InsecureSkipVerify: true})
	assert.Error(t, err)
	_, err = tls.Dial("tcp", address, &tls.Config{ServerName: "three.db.example.com", InsecureSkipVerify: true})
	assert.Error(t, err)

	// A document without the routes closes the port.
	p.mustApply(document("r2"))
	assert.Empty(t, p.status().TCPPorts)
	_, err = net.DialTimeout("tcp", address, time.Second)
	assert.Error(t, err)
}

func echoWebSocket(w http.ResponseWriter, r *http.Request) {
	c, err := websocket.Accept(w, r, &websocket.AcceptOptions{})
	if err != nil {
		return
	}
	defer c.CloseNow()
	for {
		kind, body, err := c.Read(r.Context())
		if err != nil {
			return
		}
		if c.Write(r.Context(), kind, body) != nil {
			return
		}
	}
}

func (p *testProxy) dialWebSocket(t *testing.T, url string) *websocket.Conn {
	t.Helper()
	conn, _, err := websocket.Dial(t.Context(), url, &websocket.DialOptions{HTTPClient: p.client()})
	require.NoError(t, err)
	t.Cleanup(func() { _ = conn.CloseNow() })
	return conn
}

func assertEcho(t *testing.T, conn *websocket.Conn, message string) {
	t.Helper()
	require.NoError(t, conn.Write(t.Context(), websocket.MessageText, []byte(message)))
	_, body, err := conn.Read(t.Context())
	require.NoError(t, err)
	assert.Equal(t, message, string(body))
}

func (p *testProxy) metricsBody(t *testing.T, path string) string {
	t.Helper()
	resp, err := http.Get("http://" + p.server.upgrader.Addr("metrics") + path)
	require.NoError(t, err)
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	require.NoError(t, err)
	return string(body)
}

func tcpEcho(t *testing.T) string {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err)
	t.Cleanup(func() { listener.Close() })
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			go func() {
				defer conn.Close()
				_, _ = io.Copy(conn, conn)
			}()
		}
	}()
	return listener.Addr().String()
}

func assertTCPEcho(t *testing.T, conn net.Conn, message string) {
	t.Helper()
	_, err := conn.Write([]byte(message + "\n"))
	require.NoError(t, err)
	line, err := bufio.NewReader(conn).ReadString('\n')
	require.NoError(t, err)
	assert.Equal(t, message, strings.TrimSpace(line))
}

func freePort(t *testing.T) int {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err)
	defer listener.Close()
	return listener.Addr().(*net.TCPAddr).Port
}

// A damaged state starts the proxy as a first boot does: it serves nothing until the Agent, which sees that it has no
// revision, sends its document.
func TestServer_StartsWithADamagedStateAndTakesTheNextDocument(t *testing.T) {
	for name, damaged := range map[string]string{"empty": "", "truncated": `{"revision":"r1","rou`,
		"garbage": strings.Repeat("\x00", 64)} {
		t.Run(name, func(t *testing.T) {
			p := startTestProxy(t)
			p.server.Shutdown()
			require.NoError(t, os.WriteFile(p.config.StatePath, []byte(damaged), 0o600))

			cfg := p.config
			cfg.ControlSocket = shortSocketPath(t)
			restarted := startTestProxyWithConfig(t, cfg, p.certDir)
			assert.Equal(t, "", restarted.status().Revision)

			_, web := backend(t, "web")
			doc := document("r1", route("web", "app.example.com", web))
			doc.Certificates = []config.Certificate{restarted.cert("c1", "app.example.com")}
			restarted.mustApply(doc)
			resp, _ := restarted.get("https://app.example.com/")
			assert.Equal(t, http.StatusOK, resp.StatusCode)
		})
	}
}
