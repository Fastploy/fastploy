package gateway

import (
	"bytes"
	"context"
	"encoding/binary"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

// The edges of the gateway's sessions: late answers, large reports and messages, concurrent sessions of one Server,
// closes meant for another gateway, a gateway stopping, and the public listener's boundary. The helpers are
// session_integration_test.go's.

func TestASessionTheAPIRecordedAfterTheGatewayGaveUpIsReportedEnded(t *testing.T) {
	api := newFakeAPI(t)
	api.openDelay, api.recordLate = 400*time.Millisecond, true
	gateway := startGatewayWith(t, api, Config{AuthorizationTimeout: 100 * time.Millisecond,
		ReportInterval: 50 * time.Millisecond})
	server := enrollServer(t, api)

	if _, status, _ := dial(t, gateway, signedUpgrade(t, gateway, server)); status != http.StatusServiceUnavailable {
		t.Fatalf("an answer after the gateway's deadline: %d", status)
	}
	// The API records it only after the gateway stopped waiting, and after its first reports: the gateway keeps
	// reporting it ended until the API has had time to record it, so it is not left open there. A report may close it
	// before a poll sees it open, so the check is that it was recorded at all.
	eventually(t, 2*time.Second, "the API recorded it", func() bool { return api.everRecorded(server.ID) })
	eventually(t, 3*time.Second, "the session is closed by a later report", func() bool {
		return api.openSessionOf(server.ID).id == ""
	})
}

func TestAnAbandonedUpgradeDoesNotForceAReport(t *testing.T) {
	api := newFakeAPI(t)
	api.openDelay = 300 * time.Millisecond
	gateway := startGatewayWith(t, api, Config{AuthorizationTimeout: 100 * time.Millisecond, ReportInterval: time.Hour})
	server := enrollServer(t, api)
	for range 3 {
		if _, status, _ := dial(t, gateway, signedUpgrade(t, gateway, server)); status != http.StatusServiceUnavailable {
			t.Fatalf("an answer after the gateway's deadline: %d", status)
		}
	}
	time.Sleep(300 * time.Millisecond)
	api.mu.Lock()
	reports := len(api.reports)
	api.mu.Unlock()
	if reports != 0 {
		t.Fatalf("%d reports forced by upgrades the gateway gave up on", reports)
	}
}

func TestALargeAnswerToAReportIsRead(t *testing.T) {
	api := newFakeAPI(t)
	api.extraClosed = reportChunk
	gateway := startGatewayWith(t, api, Config{ReportInterval: time.Hour})
	ended, _ := newSessionID()
	gateway.sessions.mu.Lock()
	gateway.sessions.ended[ended] = time.Time{}
	gateway.sessions.mu.Unlock()

	gateway.report(context.Background(), true)
	if _, after := gateway.sessions.snapshot(); len(after) != 0 {
		t.Fatalf("a report answered with %d closed sessions failed", reportChunk)
	}
}

func TestASessionStillOpeningWhenTheGatewayStopsIsReportedEnded(t *testing.T) {
	api := newFakeAPI(t)
	gateway := startGatewayWith(t, api, Config{ReportInterval: time.Hour})
	server := enrollServer(t, api)
	release := make(chan struct{})
	api.hold = release
	go func() { _, _, _ = dial(t, gateway, signedUpgrade(t, gateway, server)) }()
	eventually(t, 2*time.Second, "the API recorded it", func() bool { return api.openSessionOf(server.ID).id != "" })
	id := api.openSessionOf(server.ID).id

	// The gateway stops while the API is still deciding: Close waits for the decision, and the session never goes
	// live but is reported ended.
	time.AfterFunc(200*time.Millisecond, func() { close(release) })
	gateway.Close()
	if !api.reported(id) || gateway.sessions.current(server.ID) != nil {
		t.Fatal("a session that went live as the gateway stopped was neither closed nor reported ended")
	}
}

func TestReportsOutlastTheSessionDeadlineAndGoInChunks(t *testing.T) {
	api := newFakeAPI(t)
	api.reportDelay = 300 * time.Millisecond
	gateway := startGatewayWith(t, api, Config{AuthorizationTimeout: 100 * time.Millisecond, ReportInterval: time.Hour})
	ended := make([]string, 12_001)
	gateway.sessions.mu.Lock()
	for index := range ended {
		ended[index], _ = newSessionID()
		gateway.sessions.ended[ended[index]] = time.Time{}
	}
	gateway.sessions.mu.Unlock()

	gateway.report(context.Background(), true)
	api.mu.Lock()
	reports := slices.Clone(api.reports)
	api.mu.Unlock()
	sent := 0
	for _, report := range reports {
		if len(report.Ended) > reportChunk {
			t.Fatalf("a report of %d ended sessions", len(report.Ended))
		}
		sent += len(report.Ended)
	}
	if len(reports) != 3 || sent != len(ended) {
		t.Fatalf("%d reports of %d ended sessions", len(reports), sent)
	}
	if _, after := gateway.sessions.snapshot(); len(after) != 0 {
		t.Fatalf("%d ended sessions still to report", len(after))
	}
}

func TestTheGatewayClosesASessionThatSendsAnOversizedMessage(t *testing.T) {
	api := newFakeAPI(t)
	gateway := startGateway(t, api, "127.0.0.1:0")
	server := enrollServer(t, api)
	ws, status, _ := dial(t, gateway, signedUpgrade(t, gateway, server))
	if status != http.StatusSwitchingProtocols {
		t.Fatalf("the session: %d", status)
	}
	eventually(t, 2*time.Second, "the session is live", func() bool { return gateway.sessions.current(server.ID) != nil })
	closed := readUntilClosed(ws)
	// A well-formed remotedialer SyncConnections message (id, connection 0, type 8) listing 256 Ki connections.
	message := binary.AppendVarint(binary.AppendVarint(binary.AppendVarint(nil, 1), 0), 8)
	message = append(message, make([]byte, 2<<20)...)
	// The gateway may close the connection before the whole message is written.
	_ = ws.WriteMessage(websocket.BinaryMessage, message)
	select {
	case <-closed:
	case <-time.After(3 * time.Second):
		t.Fatal("the gateway read a 2 MiB message")
	}
}

func TestConcurrentSessionsOfAServerKeepTheOneTheAPIOpenedLast(t *testing.T) {
	api := newFakeAPI(t)
	gateway := startGateway(t, api, "127.0.0.1:0")
	server := enrollServer(t, api)
	api.skipClose = true
	// The API records the first, then the second; the second's answer reaches the gateway first.
	release := make(chan struct{})
	api.hold = release

	first := make(chan *websocket.Conn, 1)
	go func() {
		ws, _, _ := dial(t, gateway, signedUpgrade(t, gateway, server))
		first <- ws
	}()
	eventually(t, 2*time.Second, "the API recorded the first", func() bool { return api.openSessionOf(server.ID).id != "" })
	firstID := api.openSessionOf(server.ID).id
	second, status, _ := dial(t, gateway, signedUpgrade(t, gateway, server))
	if status != http.StatusSwitchingProtocols {
		t.Fatalf("the second session: %d", status)
	}
	secondID := api.openSessionOf(server.ID).id
	eventually(t, 2*time.Second, "the second is live", func() bool {
		current := gateway.sessions.current(server.ID)
		return current != nil && current.id == secondID
	})
	close(release)
	if ws := <-first; ws != nil {
		<-readUntilClosed(ws)
	}
	secondClosed := readUntilClosed(second)
	time.Sleep(200 * time.Millisecond)
	select {
	case <-secondClosed:
		t.Fatal("the session the API opened last was closed")
	default:
	}
	if current := gateway.sessions.current(server.ID); current == nil || current.id != secondID || current.id == firstID {
		t.Fatalf("the live session is %+v, want %s", current, secondID)
	}
}

func TestAGatewayClosesOnlyItsOwnSessions(t *testing.T) {
	api := newFakeAPI(t)
	gateway := startGateway(t, api, "127.0.0.1:0")
	server := enrollServer(t, api)
	runAgent(t, gateway, server, "agent").welcomed(t, gateway, 5*time.Second)

	other, _ := newSessionID()
	request, _ := http.NewRequest(http.MethodDelete,
		gateway.internalURL+"/server/"+server.ID+"/session?gateway="+other, nil)
	request.Header.Set("Authorization", "Bearer "+testGatewayKey)
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	_ = response.Body.Close()
	if response.StatusCode != http.StatusConflict || gateway.sessions.current(server.ID) == nil {
		t.Fatalf("another gateway's close answered %d and closed the session", response.StatusCode)
	}
}

func TestAGatewayOnlyStartsWithAPrivateInstanceURL(t *testing.T) {
	for url, ok := range map[string]bool{
		"http://127.0.0.1:3901":              true,
		"http://10.1.2.3:3901":               true,
		"http://fastploy-agent-gateway:3901": true,
		"http://gateway.internal:3901":       true,
		"http://localhost:3901":              true,
		"http://LOCALHOST:3901":              true,
		"https://127.0.0.1:3901":             false,
		"http://gateway.example.com:3901":    false,
		"http://203.0.113.5:3901":            false,
		"http://127.0.0.1:3901/path":         false,
		"http://user:pw@127.0.0.1:3901":      false,
	} {
		_, err := New(Config{AppUpstreamURL: "http://127.0.0.1:1", GatewayKey: testGatewayKey, InstanceURL: url})
		if (err == nil) != ok {
			t.Fatalf("%s: err %v, want ok=%v", url, err, ok)
		}
	}
}

func TestAStoppingGatewayReportsItsSessionsEnded(t *testing.T) {
	api := newFakeAPI(t)
	gateway := startGatewayWith(t, api, Config{ReportInterval: time.Hour})
	server := enrollServer(t, api)
	welcome := runAgent(t, gateway, server, "agent").welcomed(t, gateway, 5*time.Second)

	gateway.Close()
	eventually(t, 3*time.Second, "the stopped gateway reported the session ended", func() bool {
		return api.reported(welcome.SessionID)
	})
}

func TestASessionEndingReportsOnlyWhatEnded(t *testing.T) {
	api := newFakeAPI(t)
	gateway := startGatewayWith(t, api, Config{ReportInterval: time.Hour})
	staying, leaving := enrollServer(t, api), enrollServer(t, api)
	runAgent(t, gateway, staying, "staying").welcomed(t, gateway, 5*time.Second)
	ws, status, _ := dial(t, gateway, signedUpgrade(t, gateway, leaving))
	if status != http.StatusSwitchingProtocols {
		t.Fatalf("the session: %d", status)
	}
	eventually(t, 2*time.Second, "both sessions are live", func() bool { return len(gateway.sessions.list()) == 2 })
	ended := api.openSessionOf(leaving.ID).id

	_ = ws.Close()
	eventually(t, 2*time.Second, "the ended session is reported", func() bool { return api.reported(ended) })
	// Renewing every live session is the 20-second report's work: one session ending does not renew them all.
	api.mu.Lock()
	reports := slices.Clone(api.reports)
	api.mu.Unlock()
	for _, report := range reports {
		if report.Live == nil || len(report.Live) != 0 {
			t.Fatalf("a report forced by a session's end carries live %v", report.Live)
		}
	}
	gateway.report(context.Background(), true)
	api.mu.Lock()
	last := api.reports[len(api.reports)-1]
	api.mu.Unlock()
	if len(last.Live) != 1 || last.Live[0] != api.openSessionOf(staying.ID).id {
		t.Fatalf("the periodic report carries live %v", last.Live)
	}
}

func TestALimitCountsAnIPv6AddressByItsSlash64(t *testing.T) {
	// httptest's connections come from 192.0.2.1, standing in for cloudflared.
	server := newTestServer(t, Config{AppUpstreamURL: "http://127.0.0.1:1", GatewayKey: testGatewayKey,
		ChallengesPerMinute: 1, TrustedProxies: []netip.Prefix{netip.MustParsePrefix("192.0.2.0/24")}})
	for _, tc := range []struct {
		address string
		want    int
	}{
		{"2001:db8:1:2::1", http.StatusOK},
		// Another address of the same /64, which one subscriber usually holds whole.
		{"2001:0db8:0001:0002:ffff:ffff:ffff:fffe", http.StatusTooManyRequests},
		{"2001:db8:1:3::1", http.StatusOK},
		{"192.0.2.1", http.StatusOK},
		// The same IPv4 address, mapped into IPv6.
		{"::ffff:192.0.2.1", http.StatusTooManyRequests},
	} {
		request := httptest.NewRequest(http.MethodGet, "http://gateway"+challengePath, nil)
		request.Header.Set("CF-Connecting-IP", tc.address)
		response := httptest.NewRecorder()
		server.PublicHandler().ServeHTTP(response, request)
		if response.Code != tc.want {
			t.Fatalf("%s: %d, want %d", tc.address, response.Code, tc.want)
		}
	}
}

func TestAFullAddressLimiterCountsNewAddressesTogether(t *testing.T) {
	limiter := newAddressLimiter(1, time.Minute)
	limiter.maxAddresses, limiter.overflowLimit = 2, 3
	now := time.Now()
	if !limiter.allow("192.0.2.1", now) || !limiter.allow("192.0.2.2", now) {
		t.Fatal("the first two addresses were refused")
	}
	// Past the table's size, new addresses share one generous count, so a flood of addresses cannot lock every
	// reconnecting Agent out for the rest of the window; the table stays its size.
	for index := range 3 {
		if !limiter.allow(fmt.Sprintf("192.0.2.%d", 10+index), now) {
			t.Fatalf("new address %d refused while the shared count has room", index)
		}
	}
	if limiter.allow("192.0.2.99", now) {
		t.Fatal("a new address passed the shared count's limit")
	}
	if limiter.allow("192.0.2.1", now) {
		t.Fatal("a counted address passed its own limit")
	}
	if len(limiter.counts) != 2 {
		t.Fatalf("%d addresses counted", len(limiter.counts))
	}
	if !limiter.allow("192.0.2.99", now.Add(time.Minute)) {
		t.Fatal("a new window refused a new address")
	}
}

func TestAnUnparseableCloudflareAddressCountsAsTheConnection(t *testing.T) {
	server := newTestServer(t, Config{AppUpstreamURL: "http://127.0.0.1:1", GatewayKey: testGatewayKey,
		ChallengesPerMinute: 1})
	for attempt, want := range []int{http.StatusOK, http.StatusTooManyRequests} {
		request := httptest.NewRequest(http.MethodGet, "http://gateway"+challengePath, nil)
		// Each attempt a different, long value: none of them becomes a count of its own.
		request.Header.Set("CF-Connecting-IP", strings.Repeat(fmt.Sprint(attempt), 16<<10))
		response := httptest.NewRecorder()
		server.PublicHandler().ServeHTTP(response, request)
		if response.Code != want {
			t.Fatalf("attempt %d: %d, want %d", attempt, response.Code, want)
		}
	}
	for key := range server.challengeLimit.counts {
		if key != "192.0.2.1" {
			t.Fatalf("counted as %.40q", key)
		}
	}
}

func TestTheGatewayAsksTheAPIAboutABoundedNumberOfSessionsAtOnce(t *testing.T) {
	api := newFakeAPI(t)
	gateway := startGatewayWith(t, api, Config{MaxOpening: 1})
	server := enrollServer(t, api)
	release := make(chan struct{})
	api.hold = release
	first := make(chan int, 1)
	go func() {
		_, status, _ := dial(t, gateway, signedUpgrade(t, gateway, server))
		first <- status
	}()
	eventually(t, 2*time.Second, "the API is deciding on the first", func() bool { return api.openSessionOf(server.ID).id != "" })

	other := enrollServer(t, api)
	started := time.Now()
	if _, status, _ := dial(t, gateway, signedUpgrade(t, gateway, other)); status != http.StatusServiceUnavailable {
		t.Fatalf("a session past the gateway's bound: %d", status)
	}
	if waited := time.Since(started); waited > time.Second {
		t.Fatalf("a session past the bound waited %s", waited)
	}
	close(release)
	if status := <-first; status != http.StatusSwitchingProtocols {
		t.Fatalf("the first session: %d", status)
	}
	if _, status, _ := dial(t, gateway, signedUpgrade(t, gateway, other)); status != http.StatusSwitchingProtocols {
		t.Fatalf("a session once the bound has room: %d", status)
	}
}

func TestTheLargestHelloOpensASession(t *testing.T) {
	api := newFakeAPI(t)
	gateway := startGateway(t, api, "127.0.0.1:0")
	server := enrollServer(t, api)
	padding := bytes.Repeat([]byte(" "), maxHelloBytes-len(server.hello))
	server.hello = append(slices.Clone(server.hello), padding...)
	if _, status, _ := dial(t, gateway, signedUpgrade(t, gateway, server)); status != http.StatusSwitchingProtocols {
		t.Fatalf("a 16 KiB hello: %d", status)
	}
	server.hello = append(server.hello, ' ')
	if _, status, _ := dial(t, gateway, signedUpgrade(t, gateway, server)); status != http.StatusBadRequest {
		t.Fatalf("a hello over 16 KiB: %d", status)
	}
}

func TestTheGatewayTellsTheAPIWhichAddressTheUpgradeCameFrom(t *testing.T) {
	api := newFakeAPI(t)
	// cloudflared on the same host, as a trusted proxy.
	gateway := startGatewayWith(t, api, Config{TrustedProxies: []netip.Prefix{netip.MustParsePrefix("127.0.0.0/8")}})
	server := enrollServer(t, api)
	upgrade := signedUpgrade(t, gateway, server)
	upgrade.Set("CF-Connecting-IP", "203.0.113.9")
	if _, status, _ := dial(t, gateway, upgrade); status != http.StatusSwitchingProtocols {
		t.Fatalf("upgrade: %d", status)
	}
	// Without Cloudflare, the connection's own address.
	if _, status, _ := dial(t, gateway, signedUpgrade(t, gateway, server)); status != http.StatusSwitchingProtocols {
		t.Fatalf("upgrade: %d", status)
	}
	api.mu.Lock()
	defer api.mu.Unlock()
	if !slices.Equal(api.addresses, []string{"203.0.113.9", "127.0.0.1"}) {
		t.Fatalf("addresses sent to the API: %q", api.addresses)
	}
}

func TestThePublicListenerHidesEverySpellingOfInternal(t *testing.T) {
	var reached []string
	app := httptest.NewServer(http.HandlerFunc(func(_ http.ResponseWriter, request *http.Request) {
		reached = append(reached, request.URL.Path)
	}))
	defer app.Close()
	server := newTestServer(t, Config{AppUpstreamURL: app.URL, GatewayKey: testGatewayKey})
	for _, path := range []string{"/internal/agent/v1/sessions", "//internal/agent/v1/sessions", "/api/../internal/x",
		"/./internal/x", "/internal"} {
		request := httptest.NewRequest(http.MethodPost, "http://gateway/", nil)
		request.URL.Path = path
		response := httptest.NewRecorder()
		server.PublicHandler().ServeHTTP(response, request)
		if response.Code != http.StatusNotFound {
			t.Fatalf("%s: %d", path, response.Code)
		}
	}
	if len(reached) != 0 {
		t.Fatalf("reached the app: %v", reached)
	}
}

// CF-Connecting-IP is Cloudflare's only on a connection from Cloudflare, or from a proxy the gateway is told to trust
// (cloudflared through Docker's published port). From anywhere else it is a header the client chose, and the gateway
// counts, and tells the API, the connection's own address.
func TestCFConnectingIPIsTrustedOnlyFromCloudflareOrATrustedProxy(t *testing.T) {
	for _, tc := range []struct {
		name    string
		remote  string
		trusted []netip.Prefix
		want    int
	}{
		// Two different headers from one untrusted connection count as that connection: the second is limited.
		{"an untrusted client", "203.0.113.50:40000", nil, http.StatusTooManyRequests},
		{"Cloudflare", "173.245.48.7:40000", nil, http.StatusOK},
		{"a trusted proxy", "172.18.0.1:40000", []netip.Prefix{netip.MustParsePrefix("172.16.0.0/12")}, http.StatusOK},
	} {
		t.Run(tc.name, func(t *testing.T) {
			server := newTestServer(t, Config{AppUpstreamURL: "http://127.0.0.1:1", GatewayKey: testGatewayKey,
				ChallengesPerMinute: 1, TrustedProxies: tc.trusted})
			status := 0
			for _, claimed := range []string{"198.51.100.1", "198.51.100.2"} {
				request := httptest.NewRequest(http.MethodGet, "http://gateway"+challengePath, nil)
				request.RemoteAddr = tc.remote
				request.Header.Set("CF-Connecting-IP", claimed)
				response := httptest.NewRecorder()
				server.PublicHandler().ServeHTTP(response, request)
				status = response.Code
			}
			if status != tc.want {
				t.Fatalf("the second address: %d, want %d", status, tc.want)
			}
		})
	}
}

// A gateway that sees CF-Connecting-IP only on connections it does not trust is misconfigured (cloudflared arrives
// from somewhere FP_AGENT_GATEWAY_TRUSTED_PROXIES does not name): it says so once, until a trusted one arrives.
func TestCFConnectingIPFromNoTrustedProxyIsWarnedOnce(t *testing.T) {
	// The default logger is global: a session another test left closing logs here too, from its own goroutine.
	var logged lockedBuffer
	previous := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&logged, nil)))
	t.Cleanup(func() { slog.SetDefault(previous) })
	server := newTestServer(t, Config{AppUpstreamURL: "http://127.0.0.1:1", GatewayKey: testGatewayKey})
	for range 3 {
		request := httptest.NewRequest(http.MethodGet, "http://gateway"+challengePath, nil)
		request.RemoteAddr = "172.18.0.1:40000"
		request.Header.Set("CF-Connecting-IP", "198.51.100.1")
		server.PublicHandler().ServeHTTP(httptest.NewRecorder(), request)
	}
	if count := strings.Count(logged.String(), "FP_AGENT_GATEWAY_TRUSTED_PROXIES"); count != 1 {
		t.Fatalf("warned %d times:\n%s", count, logged.String())
	}
}

// lockedBuffer is a bytes.Buffer that several goroutines may write to at once.
type lockedBuffer struct {
	mu     sync.Mutex
	buffer bytes.Buffer
}

func (b *lockedBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buffer.Write(p)
}

func (b *lockedBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buffer.String()
}
