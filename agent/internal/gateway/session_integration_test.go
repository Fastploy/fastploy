package gateway

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/fastploy/fastploy/agent/internal/identity"
	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	"github.com/fastploy/fastploy/agent/internal/session"
	"github.com/gorilla/websocket"
)

// These tests run real gateways and the Agent's real session client on loopback, against a stand-in for the API's
// internal session routes that keeps its records in memory, as PostgreSQL does for every API instance: one record of
// spent challenges and open sessions shared by every gateway. The API's own handlers and PostgreSQL are held to the
// same behaviour by src/__tests__/integration/app/api/agent-protocol-v1.integration.spec.ts, which runs
// contract_test.go against them.

const testGatewayKey = "fastploy-integration-gateway-key-0001"

// fakeAPI is the API's side of sessions: it verifies the signature over the hello, refuses a revoked Server, spends
// each challenge once, keeps one open session per Server, names the older it replaced, and closes it on its gateway.
type fakeAPI struct {
	t        *testing.T
	mu       sync.Mutex
	keys     map[string]string
	revoked  map[string]bool
	spent    map[string]bool
	open     map[string]fakeSession
	reports  []reportRequest
	url      string
	listener net.Listener
	// openDelay holds each open's answer this long after it is recorded; reportDelay each report's answer.
	openDelay   time.Duration
	reportDelay time.Duration
	// skipClose leaves the older session to its gateway: the API asks no gateway to close it.
	skipClose bool
	// recordLate records an open only after openDelay, rather than before it.
	recordLate bool
	// recorded lists every Server whose open was recorded, also once a report closed it again.
	recorded []string
	// extraClosed adds this many unknown sessions to each report's answer.
	extraClosed int
	// hold, when set, is waited on before the first open answers, after it is recorded.
	hold chan struct{}
	// addresses lists the address each open request named, null as "".
	addresses []string
	// agents answers the Agents' signed requests, which the gateway passes on; none are served without it.
	agents http.Handler
}

type fakeSession struct{ id, gateway, gatewayURL string }

func newFakeAPI(t *testing.T) *fakeAPI {
	t.Helper()
	api := &fakeAPI{t: t, keys: map[string]string{}, revoked: map[string]bool{}, spent: map[string]bool{},
		open: map[string]fakeSession{}}
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	server := &http.Server{Handler: http.HandlerFunc(api.serve), ReadHeaderTimeout: 5 * time.Second}
	go func() { _ = server.Serve(listener) }()
	t.Cleanup(func() { _ = server.Close() })
	api.url, api.listener = "http://"+listener.Addr().String(), listener
	return api
}

func (a *fakeAPI) enroll(serverID string, id *identity.Identity) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.keys[serverID] = id.IdentityKey()
}

func (a *fakeAPI) serve(response http.ResponseWriter, request *http.Request) {
	if a.agents != nil && strings.HasPrefix(request.URL.Path, agentProtocolMount+"/") {
		a.agents.ServeHTTP(response, request)
		return
	}
	if request.Header.Get("Authorization") != "Bearer "+testGatewayKey {
		writeJSON(response, http.StatusNotFound, v1.ErrorAnswer{Error: "Not found."})
		return
	}
	switch request.URL.Path {
	case apiSessionsPath:
		a.openSession(response, request)
	case apiReportPath:
		a.report(response, request)
	default:
		writeJSON(response, http.StatusNotFound, v1.ErrorAnswer{Error: "Not found."})
	}
}

func (a *fakeAPI) openSession(response http.ResponseWriter, request *http.Request) {
	var open openRequest
	if err := json.NewDecoder(request.Body).Decode(&open); err != nil {
		writeJSON(response, http.StatusBadRequest, v1.ErrorAnswer{Error: "The request is invalid."})
		return
	}
	hello, _ := b64.DecodeString(open.Hello)
	raw, _ := b64.DecodeString(open.Challenge)
	a.mu.Lock()
	if open.Address != nil {
		a.addresses = append(a.addresses, *open.Address)
	} else {
		a.addresses = append(a.addresses, "")
	}
	if a.recordLate {
		// The transaction commits only after the gateway stopped waiting, as under a slow row lock.
		delay := a.openDelay
		a.mu.Unlock()
		time.Sleep(delay)
		a.mu.Lock()
		a.openDelay = 0
	}
	key := a.keys[open.ServerID]
	refused := key == "" || identity.Verify(key, identity.SessionMessage(open.Challenge, open.ServerID, hello), open.Signature) != nil
	switch {
	case refused:
		a.mu.Unlock()
		writeJSON(response, http.StatusUnauthorized, v1.ErrorAnswer{Error: "The session is refused."})
		return
	case a.revoked[open.ServerID]:
		a.mu.Unlock()
		writeJSON(response, http.StatusForbidden, v1.Refusal{Refused: v1.RefusedRevoked, Protocol: v1.ProtocolRange{Min: 1, Max: 1}})
		return
	case a.spent[string(raw[8:24])]:
		a.mu.Unlock()
		writeJSON(response, http.StatusUnauthorized, v1.ErrorAnswer{Error: "The session is refused."})
		return
	}
	a.spent[string(raw[8:24])] = true
	older, hadOlder := a.open[open.ServerID]
	a.open[open.ServerID] = fakeSession{open.SessionID, open.Gateway, open.GatewayURL}
	a.recorded = append(a.recorded, open.ServerID)
	hold := a.hold
	a.hold = nil
	delay, skipClose := a.openDelay, a.skipClose
	a.mu.Unlock()
	if hadOlder && !skipClose {
		go a.closeOn(older, open.ServerID)
	}
	if hold != nil {
		<-hold
	}
	time.Sleep(delay)
	replaced := []string{}
	if hadOlder {
		replaced = append(replaced, older.id)
	}
	writeJSON(response, http.StatusOK, openAnswer{Welcome: v1.Welcome{Protocol: 1, SessionID: open.SessionID},
		Replaced: replaced})
}

func (a *fakeAPI) report(response http.ResponseWriter, request *http.Request) {
	var report reportRequest
	if err := json.NewDecoder(request.Body).Decode(&report); err != nil {
		writeJSON(response, http.StatusBadRequest, v1.ErrorAnswer{Error: "The request is invalid."})
		return
	}
	a.mu.Lock()
	a.reports = append(a.reports, report)
	for serverID, session := range a.open {
		if slices.Contains(report.Ended, session.id) {
			delete(a.open, serverID)
		}
	}
	open := map[string]bool{}
	for _, session := range a.open {
		open[session.id] = true
	}
	delay, extra := a.reportDelay, a.extraClosed
	a.mu.Unlock()
	time.Sleep(delay)
	closed := []string{}
	for range extra {
		id, _ := newSessionID()
		closed = append(closed, id)
	}
	for _, id := range report.Live {
		if !open[id] {
			closed = append(closed, id)
		}
	}
	writeJSON(response, http.StatusOK, reportAnswer{Closed: closed})
}

func (a *fakeAPI) reported(id string) bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	for _, report := range a.reports {
		if slices.Contains(report.Ended, id) {
			return true
		}
	}
	return false
}

// openSessionOf is the session the API has open for serverID.
// everRecorded says whether the API recorded a session of the Server, open now or not.
func (a *fakeAPI) everRecorded(serverID string) bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return slices.Contains(a.recorded, serverID)
}

func (a *fakeAPI) openSessionOf(serverID string) fakeSession {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.open[serverID]
}

// revoke refuses the Server's sessions from now on and closes its open one, as revoking a Server does.
func (a *fakeAPI) revoke(serverID string) {
	a.mu.Lock()
	a.revoked[serverID] = true
	open, ok := a.open[serverID]
	delete(a.open, serverID)
	a.mu.Unlock()
	if ok {
		a.closeOn(open, serverID)
	}
}

func (a *fakeAPI) closeOn(session fakeSession, serverID string) {
	target := fmt.Sprintf("%s/server/%s/session?session=%s&gateway=%s", session.gatewayURL, serverID, session.id,
		session.gateway)
	request, _ := http.NewRequest(http.MethodDelete, target, nil)
	request.Header.Set("Authorization", "Bearer "+testGatewayKey)
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		a.t.Logf("close %s on its gateway, which may be gone: %v", session.id, err)
		return
	}
	_ = response.Body.Close()
}

// testGateway is one gateway instance with its public and internal listeners on loopback.
type testGateway struct {
	*Server
	key         string
	publicURL   string
	internalURL string
	public      *http.Server
	internal    *http.Server
	stop        context.CancelFunc
}

func startGateway(t *testing.T, api *fakeAPI, publicAddress string) *testGateway {
	t.Helper()
	return startGatewayFor(t, api.url, testGatewayKey, publicAddress)
}

func startGatewayWith(t *testing.T, api *fakeAPI, config Config) *testGateway {
	t.Helper()
	config.AppUpstreamURL, config.GatewayKey = api.url, testGatewayKey
	return startGatewayConfigured(t, config, "127.0.0.1:0")
}

func startGatewayFor(t *testing.T, apiURL, key, publicAddress string) *testGateway {
	t.Helper()
	return startGatewayConfigured(t, Config{AppUpstreamURL: apiURL, GatewayKey: key}, publicAddress)
}

func startGatewayConfigured(t *testing.T, config Config, publicAddress string) *testGateway {
	t.Helper()
	public, err := net.Listen("tcp", publicAddress)
	if err != nil {
		t.Fatal(err)
	}
	internal, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	internalURL := "http://" + internal.Addr().String()
	config.InstanceURL = internalURL
	if config.ReportInterval == 0 {
		config.ReportInterval = 200 * time.Millisecond
	}
	server, err := New(config)
	if err != nil {
		t.Fatal(err)
	}
	key := config.GatewayKey
	ctx, stop := context.WithCancel(context.Background())
	gateway := &testGateway{Server: server, key: key, publicURL: "http://" + public.Addr().String(), internalURL: internalURL,
		public:   &http.Server{Handler: server.PublicHandler(), ReadHeaderTimeout: 5 * time.Second, MaxHeaderBytes: 32 << 10},
		internal: &http.Server{Handler: server.InternalHandler(), ReadHeaderTimeout: 5 * time.Second}, stop: stop}
	go func() { _ = gateway.public.Serve(public) }()
	go func() { _ = gateway.internal.Serve(internal) }()
	go server.Run(ctx)
	t.Cleanup(gateway.kill)
	return gateway
}

// kill stops the gateway as a process exit does: every listener and every session at once. http.Server.Close leaves
// hijacked connections open, so the sessions are closed here, and a session the Agent was already welcomed to but that
// is not live yet (between the upgrade and its activation) fails to activate instead of outliving the gateway.
func (g *testGateway) kill() {
	g.stop()
	_ = g.public.Close()
	_ = g.internal.Close()
	for _, session := range g.sessions.stop(time.Now()) {
		session.close()
	}
}

// callAgent sends GET /server/{serverId}/agent/{path} to the gateway's internal API.
func (g *testGateway) callAgent(t *testing.T, serverID, path string) (int, string) {
	t.Helper()
	request, _ := http.NewRequest(http.MethodGet, g.internalURL+"/server/"+serverID+"/agent"+path, nil)
	request.Header.Set("Authorization", "Bearer "+g.key)
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	body, _ := io.ReadAll(response.Body)
	return response.StatusCode, string(body)
}

type testServer struct {
	id    *identity.Identity
	ID    string
	hello []byte
}

func enrollServer(t *testing.T, api *fakeAPI) testServer {
	t.Helper()
	id, err := identity.Generate()
	if err != nil {
		t.Fatal(err)
	}
	serverID, err := newSessionID()
	if err != nil {
		t.Fatal(err)
	}
	api.enroll(serverID, id)
	return helloServer(t, serverID, id)
}

// helloServer is an enrolled Server with the hello of hello.json, naming it and its keys.
func helloServer(t *testing.T, serverID string, id *identity.Identity) testServer {
	t.Helper()
	data, err := os.ReadFile("../../protocol/v1/testdata/hello.json")
	if err != nil {
		t.Fatal(err)
	}
	var hello v1.Hello
	if err := v1.Decode(data, &hello); err != nil {
		t.Fatal(err)
	}
	hello.Server = v1.ServerKeys{ID: serverID, IdentityKey: id.IdentityKey(), SealingKey: id.SealingKey()}
	encoded, err := v1.Encode(hello)
	if err != nil {
		t.Fatal(err)
	}
	return testServer{id: id, ID: serverID, hello: encoded}
}

// testAgent is the Agent's session client run against one gateway, serving agent:80 with a handler that names it.
type testAgent struct {
	serverID string
	welcomes chan v1.Welcome
	refusals chan v1.Refusal
	stop     context.CancelFunc
	done     chan struct{}
}

func runAgent(t *testing.T, gateway *testGateway, server testServer, name string) *testAgent {
	t.Helper()
	return runAgentServing(t, gateway, server, http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		_, _ = fmt.Fprintf(response, "%s %s %s", name, request.URL.Path, request.Header.Get("Authorization"))
	}))
}

func runAgentServing(t *testing.T, gateway *testGateway, server testServer, handler http.Handler) *testAgent {
	t.Helper()
	return runAgentAt(t, gateway.publicURL, server, handler)
}

func runAgentAt(t *testing.T, publicURL string, server testServer, handler http.Handler) *testAgent {
	t.Helper()
	client, err := identity.NewClient(publicURL, "agents.fastploy.test")
	if err != nil {
		t.Fatal(err)
	}
	ctx, stop := context.WithCancel(context.Background())
	agent := &testAgent{serverID: server.ID, welcomes: make(chan v1.Welcome, 16), refusals: make(chan v1.Refusal, 16), stop: stop,
		done: make(chan struct{})}
	config := session.Config{
		Client: client, Identity: server.id, ServerID: server.ID,
		Hello:     func() ([]byte, error) { return server.hello, nil },
		Handler:   handler,
		OnWelcome: func(welcome v1.Welcome) { agent.welcomes <- welcome },
		OnRefusal: func(refusal v1.Refusal) { agent.refusals <- refusal },
	}
	go func() {
		defer close(agent.done)
		_ = session.Run(ctx, config)
	}()
	t.Cleanup(func() {
		stop()
		<-agent.done
	})
	return agent
}

// welcomed waits for the Agent's next welcome, and then until gateway holds that session live: the Agent hears the
// welcome in the upgrade's answer, a moment before the gateway makes the session its Server's live one.
func (a *testAgent) welcomed(t *testing.T, gateway *testGateway, within time.Duration) v1.Welcome {
	t.Helper()
	var welcome v1.Welcome
	select {
	case welcome = <-a.welcomes:
	case <-time.After(within):
		t.Fatalf("no session within %s", within)
	}
	eventually(t, 2*time.Second, "the welcomed session is live on the gateway", func() bool {
		current := gateway.sessions.current(a.serverID)
		return current != nil && current.id == welcome.SessionID
	})
	return welcome
}

// signedUpgrade is the session upgrade's headers for a challenge from gateway, signed by server.
func signedUpgrade(t *testing.T, gateway *testGateway, server testServer) http.Header {
	t.Helper()
	client, err := identity.NewClient(gateway.publicURL, "")
	if err != nil {
		t.Fatal(err)
	}
	challenge, err := client.Challenge(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	return http.Header{
		"X-Fastploy-Server":    {server.ID},
		"X-Fastploy-Challenge": {challenge},
		"X-Fastploy-Hello":     {b64.EncodeToString(server.hello)},
		"X-Fastploy-Signature": {server.id.SessionSignature(challenge, server.ID, server.hello)},
	}
}

// dial opens a session by hand with header, without reconnecting, and returns the connection or the refusal.
func dial(t *testing.T, gateway *testGateway, header http.Header) (*websocket.Conn, int, string) {
	t.Helper()
	ws, response, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(gateway.publicURL, "http")+sessionPath, header)
	if err == nil {
		t.Cleanup(func() { _ = ws.Close() })
		return ws, http.StatusSwitchingProtocols, response.Header.Get(welcomeHeader)
	}
	if response == nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(response.Body)
	return nil, response.StatusCode, strings.TrimSpace(string(body))
}

// eventually waits for condition, checking every 10 milliseconds, and says how long it took.
func eventually(t *testing.T, within time.Duration, what string, condition func() bool) time.Duration {
	t.Helper()
	started := time.Now()
	for !condition() {
		if time.Since(started) > within {
			t.Fatalf("%s: not within %s", what, within)
		}
		time.Sleep(10 * time.Millisecond)
	}
	return time.Since(started)
}

func TestSessionOpensAndCarriesTheGatewaysRequestsToTheAgent(t *testing.T) {
	api := newFakeAPI(t)
	gateway := startGateway(t, api, "127.0.0.1:0")
	server := enrollServer(t, api)
	agent := runAgent(t, gateway, server, "agent-1")

	welcome := agent.welcomed(t, gateway, 5*time.Second)
	if welcome.Protocol != 1 || !serverIDPattern.MatchString(welcome.SessionID) {
		t.Fatalf("welcome %+v", welcome)
	}
	status, body := gateway.callAgent(t, server.ID, "/v1/wake")
	if status != http.StatusOK || body != "agent-1 /v1/wake " {
		t.Fatalf("through the session: %d %q", status, body)
	}
	if listed := gateway.sessions.list(); len(listed) != 1 || listed[0].SessionID != welcome.SessionID {
		t.Fatalf("GET /sessions lists %+v", listed)
	}
	other := enrollServer(t, api)
	if status, _ := gateway.callAgent(t, other.ID, "/v1/wake"); status != http.StatusServiceUnavailable {
		t.Fatalf("a Server without a session answered %d", status)
	}
}

func TestSessionOpensOnlyWithAValidUnusedChallengeAndSignature(t *testing.T) {
	api := newFakeAPI(t)
	gateway := startGateway(t, api, "127.0.0.1:0")
	server := enrollServer(t, api)
	impostor := enrollServer(t, api)

	forged := signedUpgrade(t, gateway, server)
	forged.Set("X-Fastploy-Signature", impostor.id.SessionSignature(forged.Get("X-Fastploy-Challenge"), server.ID, server.hello))
	if _, status, body := dial(t, gateway, forged); status != http.StatusUnauthorized || !strings.Contains(body, "refused") {
		t.Fatalf("another key's signature: %d %s", status, body)
	}

	otherHello := signedUpgrade(t, gateway, server)
	otherHello.Set("X-Fastploy-Hello", b64.EncodeToString(append(slices.Clone(server.hello[:len(server.hello)-1]), ' ', '}')))
	if _, status, _ := dial(t, gateway, otherHello); status != http.StatusUnauthorized {
		t.Fatalf("a hello other than the one signed: %d", status)
	}

	expired := signedUpgrade(t, gateway, server)
	old := challengeWith([]byte(testGatewayKey), time.Now().Add(-time.Second).Unix(), make([]byte, challengeRandom))
	expired.Set("X-Fastploy-Challenge", old)
	expired.Set("X-Fastploy-Signature", server.id.SessionSignature(old, server.ID, server.hello))
	if _, status, body := dial(t, gateway, expired); status != http.StatusUnauthorized || !strings.Contains(body, "expired") {
		t.Fatalf("an expired challenge: %d %s", status, body)
	}

	otherKey := signedUpgrade(t, gateway, server)
	foreign := challengeWith([]byte(strings.Repeat("o", 32)), time.Now().Add(time.Minute).Unix(), make([]byte, challengeRandom))
	otherKey.Set("X-Fastploy-Challenge", foreign)
	otherKey.Set("X-Fastploy-Signature", server.id.SessionSignature(foreign, server.ID, server.hello))
	if _, status, _ := dial(t, gateway, otherKey); status != http.StatusUnauthorized {
		t.Fatalf("another key's challenge: %d", status)
	}

	valid := signedUpgrade(t, gateway, server)
	if _, status, welcome := dial(t, gateway, valid); status != http.StatusSwitchingProtocols || welcome == "" {
		t.Fatalf("a valid upgrade: %d", status)
	}
	if _, status, _ := dial(t, gateway, valid); status != http.StatusUnauthorized {
		t.Fatalf("the same challenge again on the same gateway: %d", status)
	}
}

func TestReplayingAChallengeFailsOnASecondGateway(t *testing.T) {
	api := newFakeAPI(t)
	first := startGateway(t, api, "127.0.0.1:0")
	second := startGateway(t, api, "127.0.0.1:0")
	server := enrollServer(t, api)

	upgrade := signedUpgrade(t, first, server)
	if _, status, _ := dial(t, first, upgrade); status != http.StatusSwitchingProtocols {
		t.Fatalf("the first use: %d", status)
	}
	// Within its 60 seconds, and valid on the second gateway by its key, the challenge is spent.
	if err := verifyChallenge([]byte(testGatewayKey), upgrade.Get("X-Fastploy-Challenge"), time.Now()); err != nil {
		t.Fatal(err)
	}
	if _, status, body := dial(t, second, upgrade); status != http.StatusUnauthorized {
		t.Fatalf("the replay on the second gateway: %d %s", status, body)
	}
	if listed := second.sessions.list(); len(listed) != 0 {
		t.Fatalf("the second gateway holds %+v", listed)
	}
}

func TestTwoGatewaysSharingTheKeyBothAcceptSessions(t *testing.T) {
	api := newFakeAPI(t)
	first := startGateway(t, api, "127.0.0.1:0")
	second := startGateway(t, api, "127.0.0.1:0")
	one, two := enrollServer(t, api), enrollServer(t, api)

	runAgent(t, first, one, "one").welcomed(t, first, 5*time.Second)
	runAgent(t, second, two, "two").welcomed(t, second, 5*time.Second)
	if status, body := first.callAgent(t, one.ID, "/v1/wake"); status != http.StatusOK || !strings.HasPrefix(body, "one ") {
		t.Fatalf("the first gateway: %d %q", status, body)
	}
	if status, body := second.callAgent(t, two.ID, "/v1/wake"); status != http.StatusOK || !strings.HasPrefix(body, "two ") {
		t.Fatalf("the second gateway: %d %q", status, body)
	}

	// A challenge from one gateway opens a session on the other: it is stateless.
	three := enrollServer(t, api)
	if _, status, _ := dial(t, second, signedUpgrade(t, first, three)); status != http.StatusSwitchingProtocols {
		t.Fatalf("the first gateway's challenge on the second: %d", status)
	}
}

func TestANewerSessionClosesTheOlder(t *testing.T) {
	api := newFakeAPI(t)
	first := startGateway(t, api, "127.0.0.1:0")
	second := startGateway(t, api, "127.0.0.1:0")
	server := enrollServer(t, api)

	older, status, _ := dial(t, first, signedUpgrade(t, first, server))
	if status != http.StatusSwitchingProtocols {
		t.Fatalf("the older session: %d", status)
	}
	closed := make(chan error, 1)
	go func() {
		for {
			if _, _, err := older.ReadMessage(); err != nil {
				closed <- err
				return
			}
		}
	}()
	eventually(t, 2*time.Second, "the older session is live", func() bool { return first.sessions.current(server.ID) != nil })

	// On another gateway: the API closes the older on its gateway.
	runAgent(t, second, server, "newer").welcomed(t, second, 5*time.Second)
	select {
	case <-closed:
	case <-time.After(2 * time.Second):
		t.Fatal("the older session stayed open")
	}
	eventually(t, time.Second, "the older is gone", func() bool { return first.sessions.current(server.ID) == nil })

}

func TestANewerSessionOnTheSameGatewayClosesTheOlderThere(t *testing.T) {
	api := newFakeAPI(t)
	// No report closes it either: the gateway closes the older at once, on the API's answer.
	gateway := startGatewayWith(t, api, Config{ReportInterval: time.Hour})
	server := enrollServer(t, api)
	// The API asks no gateway to close anything: the gateway closes the older on its own.
	api.skipClose = true

	older, status, _ := dial(t, gateway, signedUpgrade(t, gateway, server))
	if status != http.StatusSwitchingProtocols {
		t.Fatalf("the older session: %d", status)
	}
	closed := readUntilClosed(older)
	newer, status, _ := dial(t, gateway, signedUpgrade(t, gateway, server))
	if status != http.StatusSwitchingProtocols {
		t.Fatalf("the newer session: %d", status)
	}
	select {
	case <-closed:
	case <-time.After(2 * time.Second):
		t.Fatal("the older session stayed open")
	}
	eventually(t, 2*time.Second, "the newer is the live one", func() bool {
		current := gateway.sessions.current(server.ID)
		return current != nil && current.ws.RemoteAddr().String() == newer.LocalAddr().String()
	})
}

func readUntilClosed(ws *websocket.Conn) <-chan struct{} {
	closed := make(chan struct{})
	go func() {
		defer close(closed)
		for {
			if _, _, err := ws.ReadMessage(); err != nil {
				return
			}
		}
	}()
	return closed
}

func TestRevocationClosesTheSessionWithinOneSecond(t *testing.T) {
	api := newFakeAPI(t)
	gateway := startGateway(t, api, "127.0.0.1:0")
	server := enrollServer(t, api)
	agent := runAgent(t, gateway, server, "agent")
	agent.welcomed(t, gateway, 5*time.Second)

	// Measured from the revocation itself, which asks the gateway to close the session.
	started := time.Now()
	api.revoke(server.ID)
	eventually(t, time.Second, "the session closes", func() bool {
		status, _ := gateway.callAgent(t, server.ID, "/v1/wake")
		return status == http.StatusServiceUnavailable
	})
	took := time.Since(started)
	t.Logf("revocation closed the session after %s", took)
	if took > time.Second {
		t.Fatalf("closed after %s", took)
	}
	select {
	case refusal := <-agent.refusals:
		if refusal.Refused != v1.RefusedRevoked {
			t.Fatalf("refused %q", refusal.Refused)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the Agent was not told it is revoked")
	}
}

func TestAGatewayRestartReconnectsWithinThirtySeconds(t *testing.T) {
	api := newFakeAPI(t)
	gateway := startGateway(t, api, "127.0.0.1:0")
	server := enrollServer(t, api)
	agent := runAgent(t, gateway, server, "agent")
	before := agent.welcomed(t, gateway, 5*time.Second)

	address := strings.TrimPrefix(gateway.publicURL, "http://")
	gateway.kill()
	down := time.Now()
	time.Sleep(3 * time.Second)
	restarted := startGateway(t, api, address)
	back := time.Now()

	after := agent.welcomed(t, restarted, 30*time.Second)
	t.Logf("down for %s; the Agent was back %s after the gateway", back.Sub(down).Round(time.Millisecond),
		time.Since(back).Round(time.Millisecond))
	if after.SessionID == before.SessionID {
		t.Fatal("the same session after a restart")
	}
	if status, _ := restarted.callAgent(t, server.ID, "/v1/wake"); status != http.StatusOK {
		t.Fatalf("through the new session: %d", status)
	}
}

// serveUnavailable answers 503 on address, as Cloudflare does for a gateway that is down, and sends the time of each
// request, one per attempt of the Agent's, on attempts. The function it returns stops it.
func serveUnavailable(t *testing.T, address string, attempts chan<- time.Time) func() {
	t.Helper()
	listener, err := net.Listen("tcp", address)
	if err != nil {
		t.Fatal(err)
	}
	server := &http.Server{ReadHeaderTimeout: 5 * time.Second, Handler: http.HandlerFunc(
		func(response http.ResponseWriter, _ *http.Request) {
			// Counted once the answer is on its way: a test that stops this server on the count must not cut the
			// answer short, or the Agent's HTTP client retries the GET on the gateway that replaced it.
			writeJSON(response, http.StatusServiceUnavailable, errUnavailable)
			response.(http.Flusher).Flush()
			attempts <- time.Now()
		})}
	go func() { _ = server.Serve(listener) }()
	return func() { _ = server.Close() }
}

func TestAGatewayBackAfterALongOutageIsReachedWithinThirtySeconds(t *testing.T) {
	api := newFakeAPI(t)
	gateway := startGateway(t, api, "127.0.0.1:0")
	server := enrollServer(t, api)
	agent := runAgent(t, gateway, server, "agent")
	agent.welcomed(t, gateway, 5*time.Second)

	address := strings.TrimPrefix(gateway.publicURL, "http://")
	gateway.kill()
	attempts := make(chan time.Time, 16)
	stop := serveUnavailable(t, address, attempts)
	// The fourth failed attempt (after 1–2, 2–4, 4–8 and 8–16 seconds) brings the backoff to its ceiling: the Agent's
	// next wait is the longest, 15 to 30 seconds. The gateway comes back just after it, the worst moment.
	for attempt := range 4 {
		select {
		case <-attempts:
		case <-time.After(20 * time.Second):
			t.Fatalf("no attempt %d", attempt+1)
		}
	}
	stop()
	restarted := startGateway(t, api, address)
	back := time.Now()

	agent.welcomed(t, restarted, 32*time.Second)
	took := time.Since(back)
	t.Logf("the Agent was back %s after the gateway", took.Round(time.Millisecond))
	if took < 14*time.Second || took > 31*time.Second {
		t.Fatalf("back after %s, want the ceiling's wait of 15 to 30 seconds", took)
	}
	if status, _ := restarted.callAgent(t, server.ID, "/v1/wake"); status != http.StatusOK {
		t.Fatalf("through the new session: %d", status)
	}
}

func TestTheInternalAPIRefusesWithoutTheKeyAndKeepsAgentPathsInside(t *testing.T) {
	api := newFakeAPI(t)
	gateway := startGateway(t, api, "127.0.0.1:0")
	server := enrollServer(t, api)
	runAgent(t, gateway, server, "agent").welcomed(t, gateway, 5*time.Second)

	for _, tc := range []struct {
		method, path, authorization string
		want                        int
	}{
		{http.MethodGet, "/sessions", "", http.StatusUnauthorized},
		{http.MethodDelete, "/server/" + server.ID + "/session", "Bearer wrong", http.StatusUnauthorized},
		{http.MethodGet, "/server/" + server.ID + "/agent/v1/../../x", "Bearer " + testGatewayKey, http.StatusNotFound},
		{http.MethodGet, "/server/" + strings.ToUpper(server.ID) + "/agent/v1/wake", "Bearer " + testGatewayKey, http.StatusNotFound},
		{http.MethodGet, "/server/" + server.ID + "/session", "Bearer " + testGatewayKey, http.StatusMethodNotAllowed},
		{http.MethodDelete, "/server/" + server.ID + "/session?session=x", "Bearer " + testGatewayKey, http.StatusBadRequest},
	} {
		request, _ := http.NewRequest(tc.method, gateway.internalURL+tc.path, nil)
		if tc.authorization != "" {
			request.Header.Set("Authorization", tc.authorization)
		}
		response, err := http.DefaultClient.Do(request)
		if err != nil {
			t.Fatal(err)
		}
		_ = response.Body.Close()
		if response.StatusCode != tc.want {
			t.Fatalf("%s %s: %d, want %d", tc.method, tc.path, response.StatusCode, tc.want)
		}
	}
	// The Agent never sees the gateway key, nor any other Authorization.
	if status, body := gateway.callAgent(t, server.ID, "/v1/wake"); status != http.StatusOK || strings.Contains(body, "Bearer") {
		t.Fatalf("%d %q", status, body)
	}
	// The public listener never passes /internal/ on to the API.
	response, err := http.Post(gateway.publicURL+apiSessionsPath, "application/json", strings.NewReader("{}"))
	if err != nil {
		t.Fatal(err)
	}
	_ = response.Body.Close()
	if response.StatusCode != http.StatusNotFound {
		t.Fatalf("public %s: %d", apiSessionsPath, response.StatusCode)
	}
}

func TestASessionWhoseHelloWentStaleOpensAgainWithANewHello(t *testing.T) {
	api := newFakeAPI(t)
	gateway := startGateway(t, api, "127.0.0.1:0")
	server := enrollServer(t, api)
	client, err := identity.NewClient(gateway.publicURL, "agents.fastploy.test")
	if err != nil {
		t.Fatal(err)
	}
	var stale atomic.Bool
	var hellos atomic.Int32
	welcomes := make(chan v1.Welcome, 4)
	ctx, stop := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		_ = session.Run(ctx, session.Config{Client: client, Identity: server.id, ServerID: server.ID,
			Hello: func() ([]byte, error) {
				hellos.Add(1)
				stale.Store(false)
				return server.hello, nil
			},
			Handler:   http.NotFoundHandler(),
			OnWelcome: func(welcome v1.Welcome) { welcomes <- welcome },
			Stale:     stale.Load, StaleEvery: 20 * time.Millisecond})
	}()
	t.Cleanup(func() {
		stop()
		<-done
	})
	first := <-welcomes
	// An install step added a capability: the session closes and the next one says so in its hello.
	stale.Store(true)
	select {
	case second := <-welcomes:
		if second.SessionID == first.SessionID || hellos.Load() != 2 {
			t.Fatalf("sessions %s then %s after %d hellos", first.SessionID, second.SessionID, hellos.Load())
		}
	case <-time.After(10 * time.Second):
		t.Fatal("the stale session was not opened again")
	}
}

func TestASessionThatStopsAnsweringEndsWithinSilentAfterAndTheAPIHearsOfIt(t *testing.T) {
	api := newFakeAPI(t)
	const silentAfter = 400 * time.Millisecond
	gateway := startGatewayWith(t, api, Config{SilentAfter: silentAfter})
	healthy := enrollServer(t, api)
	answering := runAgent(t, gateway, healthy, "agent").welcomed(t, gateway, 5*time.Second)

	// A session dialled by hand and never read answers no ping, as an Agent whose Server lost power.
	silent := enrollServer(t, api)
	if ws, status, _ := dial(t, gateway, signedUpgrade(t, gateway, silent)); ws == nil {
		t.Fatalf("the silent session was refused: %d", status)
	}
	eventually(t, 2*time.Second, "the silent session is live", func() bool { return gateway.sessions.current(silent.ID) != nil })
	session := api.openSessionOf(silent.ID)
	took := eventually(t, 10*silentAfter, "the API hears the silent session ended", func() bool {
		return gateway.sessions.current(silent.ID) == nil && api.reported(session.id)
	})
	t.Logf("the silent session ended and was reported %s after it went live", took.Round(time.Millisecond))
	if took < silentAfter/2 {
		t.Fatalf("ended after %s, before it could have been silent for %s", took, silentAfter)
	}
	// The Agent that answers the pings kept its session all along.
	if current := gateway.sessions.current(healthy.ID); current == nil || current.id != answering.SessionID {
		t.Fatal("the answering session was ended too")
	}
}
