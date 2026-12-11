package gateway

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httputil"
	"net/netip"
	"net/url"
	"path"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	"github.com/gorilla/websocket"
	"github.com/rancher/remotedialer"
)

// Protocol 1's sessions. The Agent opens a WebSocket with a challenge and its signed hello; the API decides, records an
// AgentSession and answers a welcome or a refusal; the gateway then carries the session with remotedialer and dials
// agent:80 through it for the API and the worker.
const (
	challengePath = "/v1/challenge"
	sessionPath   = "/v1/session"

	apiSessionsPath = "/internal/agent/v1/sessions"
	apiReportPath   = "/internal/agent/v1/sessions/report"

	// agentAddress is the one address the gateway dials on an Agent. The Agent dials nothing through the session:
	// remotedialer numbers each side's connections from its own counter, so dials from both ends of one session
	// would collide. The Agent's own requests are signed requests.
	agentAddress  = "agent:80"
	welcomeHeader = "X-Fastploy-Welcome"
	maxHelloBytes = 16 << 10
	maxAPIAnswer  = 64 << 10
	// maxReportAnswer bounds a report's answer: up to reportChunk closed sessions of 39 bytes each.
	maxReportAnswer = 1 << 20
	// maxMessageBytes bounds one WebSocket message of a session: remotedialer's data messages carry at most 16 KiB,
	// and a list of 8,000 open connections is 64 KiB.
	maxMessageBytes = 256 << 10
)

var (
	serverIDPattern  = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)
	signaturePattern = regexp.MustCompile(`^[A-Za-z0-9_-]{86}$`)
	errUnavailable   = v1.ErrorAnswer{Error: "The control plane could not answer. Try again."}
)

// sessionUpgrade is what the Agent's upgrade carries; the API verifies the signature over it.
type sessionUpgrade struct {
	ServerID  string `json:"serverId"`
	Challenge string `json:"challenge"`
	Hello     string `json:"hello"`
	Signature string `json:"signature"`
}

// readUpgrade reads the upgrade's four headers, each in the one form protocol 1 allows.
func readUpgrade(header http.Header) (sessionUpgrade, bool) {
	upgrade := sessionUpgrade{
		ServerID:  header.Get("X-Fastploy-Server"),
		Challenge: header.Get("X-Fastploy-Challenge"),
		Hello:     header.Get("X-Fastploy-Hello"),
		Signature: header.Get("X-Fastploy-Signature"),
	}
	hello, err := b64.Strict().DecodeString(upgrade.Hello)
	ok := serverIDPattern.MatchString(upgrade.ServerID) && signaturePattern.MatchString(upgrade.Signature) &&
		err == nil && len(hello) > 0 && len(hello) <= maxHelloBytes
	return upgrade, ok
}

// agentSession is one Agent's live session on this gateway.
type agentSession struct {
	id          string
	serverID    string
	connectedAt time.Time
	ws          *websocket.Conn
	tunnel      *remotedialer.Session
	proxy       *httputil.ReverseProxy
	transport   *sessionTransport
	closeOnce   sync.Once
	// heard is when the Agent last answered a ping, in Unix nanoseconds (watch).
	heard atomic.Int64
}

func newAgentSession(id, serverID string, ws *websocket.Conn) *agentSession {
	// remotedialer reads a whole message into memory; an Agent sends at most 16 KiB of data in one, so a larger one
	// ends the session rather than the gateway's memory.
	ws.SetReadLimit(maxMessageBytes)
	// The gateway refuses every dial the Agent asks for (agentAddress).
	tunnel := remotedialer.NewClientSessionWithDialer(func(string, string) bool { return false }, ws, nil)
	transport := newSessionTransport(func(ctx context.Context) (net.Conn, error) {
		return tunnel.Dial(ctx, "tcp", agentAddress)
	})
	session := &agentSession{
		id:          id,
		serverID:    serverID,
		connectedAt: time.Now().UTC(),
		ws:          ws,
		tunnel:      tunnel,
		transport:   transport,
		proxy:       agentProxy(agentAddress, transport, "Server Agent session is unavailable."),
	}
	session.heard.Store(time.Now().UnixNano())
	// remotedialer's handler renews its own read deadline; this one also notes that the Agent answered.
	pong := ws.PongHandler()
	ws.SetPongHandler(func(data string) error {
		session.heard.Store(time.Now().UnixNano())
		return pong(data)
	})
	return session
}

// watch pings the Agent every quarter of silentAfter and ends the session once it has not answered for silentAfter,
// until done closes. A Server that lost power or its network answers nothing, and remotedialer alone would hold its
// session for 60 seconds; ending it here tells the API at once (Run), so the failure detector sees the Server go
// quiet within silentAfter. Only a pong counts, never data that arrives: what a lost Server had under way may still
// come in. A pong of a Server that is only slow comes in time, since it goes ahead of the data and no more data is
// under way than the link drains in half a second (third_party/remotedialer/sender.go).
func (a *agentSession) watch(silentAfter time.Duration, done <-chan struct{}) {
	ticker := time.NewTicker(silentAfter / 4)
	defer ticker.Stop()
	for {
		select {
		case <-done:
			return
		case now := <-ticker.C:
			if now.Sub(time.Unix(0, a.heard.Load())) >= silentAfter {
				slog.Warn("Agent session silent; ending it", "serverId", a.serverID, "sessionId", a.id,
					"silentFor", now.Sub(time.Unix(0, a.heard.Load())).Round(time.Second))
				a.close()
				return
			}
			// Ahead of the session's data; a ping that fails shows as silence.
			_ = a.tunnel.Ping()
		}
	}
}

// close ends the session at once: the WebSocket closes, so its Serve returns and the Agent sees it go. Only the
// goroutine that runs Serve closes the tunnel itself, since remotedialer's Close is not safe beside a running Serve.
func (a *agentSession) close() {
	a.closeOnce.Do(func() {
		_ = a.ws.Close()
		a.transport.CloseIdleConnections()
	})
}

// sessionRegistry is this gateway's sessions: the live one of each Server, those the API is deciding on, and those
// that ended before the API heard of it.
type sessionRegistry struct {
	mu       sync.Mutex
	byServer map[string]*agentSession
	byID     map[string]*agentSession
	// pending maps a session the API is deciding on to its Server; cancelled holds those closed meanwhile.
	pending   map[string]string
	cancelled map[string]bool
	// ended maps a session to report ended to the time until which it is reported again: zero once is enough;
	// one the gateway gave up waiting on is reported for 30 seconds, as the API may record it after the first report.
	ended    map[string]time.Time
	stopping bool
	kick     chan struct{}
}

func newSessionRegistry() *sessionRegistry {
	return &sessionRegistry{
		byServer:  map[string]*agentSession{},
		byID:      map[string]*agentSession{},
		pending:   map[string]string{},
		cancelled: map[string]bool{},
		ended:     map[string]time.Time{},
		kick:      make(chan struct{}, 1),
	}
}

func (r *sessionRegistry) begin(id, serverID string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.pending[id] = serverID
}

// abandon forgets a session that never went live. One the API may have recorded is reported ended by the next
// reports, for 30 seconds, without waking the report loop: anyone can make the gateway give up on an upgrade.
func (r *sessionRegistry) abandon(id string, recorded bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	delete(r.pending, id)
	delete(r.cancelled, id)
	if recorded {
		r.ended[id] = time.Now().Add(lateRecordWindow)
	}
}

// activate makes session its Server's live one, unless it was closed while the API decided or the gateway is
// stopping, and returns the Server's older session on this gateway, which the caller closes.
func (r *sessionRegistry) activate(session *agentSession) (older *agentSession, ok bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	delete(r.pending, session.id)
	if r.cancelled[session.id] || r.stopping {
		delete(r.cancelled, session.id)
		r.ended[session.id] = time.Time{}
		r.wake()
		return nil, false
	}
	older = r.byServer[session.serverID]
	r.byServer[session.serverID] = session
	r.byID[session.id] = session
	return older, true
}

// remove forgets an ended session, and reports it to the API soon.
func (r *sessionRegistry) remove(session *agentSession) {
	r.mu.Lock()
	if r.byServer[session.serverID] == session {
		delete(r.byServer, session.serverID)
	}
	delete(r.byID, session.id)
	r.ended[session.id] = time.Time{}
	r.mu.Unlock()
	r.wake()
}

func (r *sessionRegistry) wake() {
	select {
	case r.kick <- struct{}{}:
	default:
	}
}

func (r *sessionRegistry) all() []*agentSession {
	r.mu.Lock()
	defer r.mu.Unlock()
	sessions := make([]*agentSession, 0, len(r.byID))
	for _, session := range r.byID {
		sessions = append(sessions, session)
	}
	return sessions
}

func (r *sessionRegistry) current(serverID string) *agentSession {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.byServer[serverID]
}

// closeServer closes serverID's sessions on this gateway, or only sessionID when it is set, including one the API is
// still deciding on, and says how many it closed.
func (r *sessionRegistry) closeServer(serverID, sessionID string) int {
	r.mu.Lock()
	var closing []*agentSession
	for _, session := range r.byID {
		if session.serverID == serverID && (sessionID == "" || session.id == sessionID) {
			closing = append(closing, session)
		}
	}
	for id, server := range r.pending {
		if server == serverID && (sessionID == "" || id == sessionID) {
			r.cancelled[id] = true
		}
	}
	r.mu.Unlock()
	for _, session := range closing {
		session.close()
	}
	return len(closing)
}

func (r *sessionRegistry) closeIDs(ids []string) {
	r.mu.Lock()
	var closing []*agentSession
	for _, id := range ids {
		if session := r.byID[id]; session != nil {
			closing = append(closing, session)
		}
	}
	r.mu.Unlock()
	for _, session := range closing {
		session.close()
	}
}

// snapshot is what the next report says: the live sessions and those that ended since the last report.
func (r *sessionRegistry) snapshot() (live, ended []string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	live, ended = []string{}, []string{}
	for id := range r.byID {
		live = append(live, id)
	}
	for id := range r.ended {
		ended = append(ended, id)
	}
	return live, ended
}

// reported forgets the ended sessions a report carried, except those still to be reported again.
func (r *sessionRegistry) reported(ended []string, now time.Time) {
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, id := range ended {
		if until, ok := r.ended[id]; ok && !until.After(now) {
			delete(r.ended, id)
		}
	}
}

// stop makes every later activation fail, waits until no session is waiting on the API's decision or until the
// deadline, and returns the live sessions to close.
func (r *sessionRegistry) stop(deadline time.Time) []*agentSession {
	r.mu.Lock()
	r.stopping = true
	r.mu.Unlock()
	for time.Now().Before(deadline) {
		r.mu.Lock()
		pending := len(r.pending)
		r.mu.Unlock()
		if pending == 0 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	return r.all()
}

type sessionInfo struct {
	SessionID   string    `json:"sessionId"`
	ServerID    string    `json:"serverId"`
	ConnectedAt time.Time `json:"connectedAt"`
}

func (r *sessionRegistry) list() []sessionInfo {
	r.mu.Lock()
	defer r.mu.Unlock()
	sessions := make([]sessionInfo, 0, len(r.byServer))
	for _, session := range r.byServer {
		sessions = append(sessions, sessionInfo{session.id, session.serverID, session.connectedAt})
	}
	return sessions
}

// serveChallenge answers GET /v1/challenge.
func (s *Server) serveChallenge(response http.ResponseWriter, request *http.Request) {
	if !s.allowPublic(response, request, s.challengeLimit) {
		return
	}
	challenge, err := issueChallenge(s.key, time.Now())
	if err != nil {
		writeJSON(response, http.StatusServiceUnavailable, errUnavailable)
		return
	}
	writeJSON(response, http.StatusOK, v1.Challenge{Challenge: challenge})
}

// serveSession answers GET /v1/session: the signed upgrade, the API's decision, then the session until it ends.
func (s *Server) serveSession(response http.ResponseWriter, request *http.Request) {
	if !s.allowPublic(response, request, s.sessionLimit) {
		return
	}
	upgrade, ok := readUpgrade(request.Header)
	if !ok || !websocket.IsWebSocketUpgrade(request) {
		writeJSON(response, http.StatusBadRequest, v1.ErrorAnswer{Error: "The session request is invalid."})
		return
	}
	if verifyChallenge(s.key, upgrade.Challenge, time.Now()) != nil {
		writeJSON(response, http.StatusUnauthorized, v1.ErrorAnswer{Error: errChallenge.Error() + "."})
		return
	}
	sessionID, err := newSessionID()
	if err != nil {
		writeJSON(response, http.StatusServiceUnavailable, errUnavailable)
		return
	}
	decision, ok := s.decide(request.Context(), sessionID, upgrade, s.clientAddress(request))
	if !ok {
		response.Header().Set("Retry-After", "3")
		writeJSON(response, http.StatusServiceUnavailable, errUnavailable)
		return
	}
	if decision.welcome == nil {
		s.sessions.abandon(sessionID, decision.recorded)
		writeJSON(response, decision.status, decision.answer)
		return
	}
	// What the API closed to open this one is closed here too, or never goes live if its answer comes later.
	for _, replaced := range decision.replaced {
		s.sessions.closeServer(upgrade.ServerID, replaced)
	}
	ws, err := s.upgrader.Upgrade(response, request, http.Header{welcomeHeader: {b64.EncodeToString(decision.welcome)}})
	if err != nil {
		s.sessions.abandon(sessionID, true)
		return
	}
	s.run(newAgentSession(sessionID, upgrade.ServerID, ws))
}

// decide asks the API about the session, unless MaxOpening sessions are already waiting on it, which says no. The
// API's 2 seconds bound how long each holds its slot.
func (s *Server) decide(ctx context.Context, sessionID string, upgrade sessionUpgrade, address string) (decision, bool) {
	select {
	case s.opening <- struct{}{}:
	default:
		return decision{}, false
	}
	defer func() { <-s.opening }()
	s.sessions.begin(sessionID, upgrade.ServerID)
	return s.open(ctx, sessionID, upgrade, address), true
}

func (s *Server) allowPublic(response http.ResponseWriter, request *http.Request, limit *addressLimiter) bool {
	if request.Method != http.MethodGet {
		response.Header().Set("Allow", http.MethodGet)
		writeJSON(response, http.StatusMethodNotAllowed, v1.ErrorAnswer{Error: "Method not allowed."})
		return false
	}
	if !limit.allow(s.clientAddress(request), time.Now()) {
		response.Header().Set("Retry-After", "60")
		writeJSON(response, http.StatusTooManyRequests, v1.ErrorAnswer{Error: "Too many attempts. Try again in one minute."})
		return false
	}
	return true
}

// run carries a welcomed session until it ends, as its Server's live session on this gateway.
func (s *Server) run(session *agentSession) {
	older, ok := s.sessions.activate(session)
	if !ok {
		session.close()
		return
	}
	if older != nil {
		older.close()
	}
	slog.Info("Agent session opened", "serverId", session.serverID, "sessionId", session.id)
	done := make(chan struct{})
	defer close(done)
	go session.watch(s.config.SilentAfter, done)
	_, err := session.tunnel.Serve(context.Background())
	session.tunnel.Close()
	session.close()
	s.sessions.remove(session)
	slog.Info("Agent session ended", "serverId", session.serverID, "sessionId", session.id, "error", err)
}

// openAnswer is the API's answer to a session it opened: the welcome for the Agent, and the Server's sessions it
// closed to open this one, which this gateway closes too if it holds them, or never lets go live if they are still
// pending here (the API's order, not the order its answers arrive in, decides which session is the Server's).
type openAnswer struct {
	Welcome  v1.Welcome `json:"welcome"`
	Replaced []string   `json:"replaced"`
}

// reportChunk is how many sessions of each list one report carries.
const reportChunk = 5_000

// lateRecordWindow is how long a session the gateway gave up waiting on is reported ended: the API's transaction may
// still commit after the gateway's 2 seconds.
const lateRecordWindow = 30 * time.Second

// openRequest is what the gateway asks the API (POST /internal/agent/v1/sessions).
type openRequest struct {
	SessionID  string `json:"sessionId"`
	Gateway    string `json:"gateway"`
	GatewayURL string `json:"gatewayUrl"`
	sessionUpgrade
	// Address is the address the upgrade came from as clientAddress sees it, which the outside probe may check;
	// the API keeps it only when it is an IP address.
	Address *string `json:"address"`
}

// decision is the API's answer to a session: the welcome to send, or the status and answer to refuse with. recorded
// says the API recorded the session, so it is reported ended if it never goes live.
type decision struct {
	welcome  []byte
	replaced []string
	status   int
	answer   any
	recorded bool
}

// decodeOpened reads the API's answer strictly and returns the welcome, encoded as protocol 1 encodes it.
func decodeOpened(answer []byte, opened *openAnswer) ([]byte, error) {
	if err := v1.Decode(answer, opened); err != nil {
		return nil, err
	}
	return v1.Encode(opened.Welcome)
}

// open asks the API to open the session. A refusal is answered as refusal.json, any other refusal as error.json, and
// an API that could not decide in time, or answered otherwise, as 503.
func (s *Server) open(ctx context.Context, sessionID string, upgrade sessionUpgrade, address string) decision {
	ctx, cancel := context.WithTimeout(ctx, s.config.AuthorizationTimeout)
	defer cancel()
	request := openRequest{sessionID, s.instanceID, s.config.InstanceURL, upgrade, nil}
	if address != "" {
		request.Address = &address
	}
	status, answer, err := s.callAPI(ctx, s.appClient, maxAPIAnswer, apiSessionsPath, request)
	unavailable := decision{status: http.StatusServiceUnavailable, answer: errUnavailable}
	if err != nil {
		// The API may have recorded it after the gateway stopped waiting: report it ended, which is harmless if not.
		slog.Warn("Agent session could not be decided", "serverId", upgrade.ServerID, "error", err)
		unavailable.recorded = true
		return unavailable
	}
	switch status {
	case http.StatusOK:
		var opened openAnswer
		welcome, err := decodeOpened(answer, &opened)
		if err != nil || opened.Welcome.SessionID != sessionID {
			unavailable.recorded = true
			return unavailable
		}
		return decision{welcome: welcome, replaced: opened.Replaced, recorded: true}
	case http.StatusForbidden:
		var refusal v1.Refusal
		if v1.Decode(answer, &refusal) != nil {
			return unavailable
		}
		return decision{status: status, answer: refusal}
	case http.StatusBadRequest, http.StatusUnauthorized, http.StatusTooManyRequests:
		var refused v1.ErrorAnswer
		if v1.Decode(answer, &refused) != nil {
			return unavailable
		}
		return decision{status: status, answer: refused}
	default:
		return unavailable
	}
}

func (s *Server) callAPI(ctx context.Context, client *http.Client, limit int64, path string, body any) (int, []byte, error) {
	encoded, err := json.Marshal(body)
	if err != nil {
		return 0, nil, err
	}
	target := s.appURL.JoinPath(path)
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, target.String(), bytes.NewReader(encoded))
	if err != nil {
		return 0, nil, err
	}
	request.Header.Set("Authorization", "Bearer "+s.config.GatewayKey)
	request.Header.Set("Content-Type", "application/json")
	response, err := client.Do(request)
	if err != nil {
		return 0, nil, err
	}
	defer response.Body.Close()
	answer, err := io.ReadAll(io.LimitReader(response.Body, limit))
	return response.StatusCode, answer, err
}

type reportRequest struct {
	Gateway string   `json:"gateway"`
	Live    []string `json:"live"`
	Ended   []string `json:"ended"`
}

type reportAnswer struct {
	Closed []string `json:"closed"`
}

// Run reports this gateway's sessions to the API every ReportInterval, and those that ended as soon as one ends, and
// closes those the API no longer has open, until ctx ends. The API renews the live ones; one not renewed for 90
// seconds, because its gateway is gone, is closed by the API's sweep. A gateway that stops calls Close.
func (s *Server) Run(ctx context.Context) {
	ticker := time.NewTicker(s.config.ReportInterval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			s.report(ctx, true)
		case <-s.sessions.kick:
			// Only what ended: renewing every live session each time one ends would cost the API a write per live
			// session per disconnect.
			s.report(ctx, false)
		}
	}
}

// Close ends the gateway's sessions: no session goes live any more, every live one is closed, and all are reported
// ended within five seconds, so the API need not wait 90 seconds to learn it. Call it once the public listener has
// shut down, so a session still being decided has gone live or been abandoned by then.
func (s *Server) Close() {
	// A decision takes at most the API's 2 seconds; the upgrade after it is immediate.
	for _, session := range s.sessions.stop(time.Now().Add(s.config.AuthorizationTimeout + time.Second)) {
		session.close()
		s.sessions.remove(session)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	s.report(ctx, true)
}

// report sends the ended sessions, and the live ones too when withLive is set, at most reportChunk of each list per
// request, each request given ten seconds: a gateway with many sessions is never cut off by the 2 seconds a session's
// opening is given.
func (s *Server) report(ctx context.Context, withLive bool) {
	live, ended := s.sessions.snapshot()
	if !withLive {
		live = live[:0]
	}
	for len(live) > 0 || len(ended) > 0 {
		liveChunk, endedChunk := live[:min(reportChunk, len(live))], ended[:min(reportChunk, len(ended))]
		live, ended = live[len(liveChunk):], ended[len(endedChunk):]
		closed, err := s.reportChunk(ctx, liveChunk, endedChunk)
		if err != nil {
			slog.Warn("Agent sessions could not be reported", "error", err)
			return
		}
		s.sessions.reported(endedChunk, time.Now())
		s.sessions.closeIDs(closed)
	}
}

func (s *Server) reportChunk(ctx context.Context, live, ended []string) ([]string, error) {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	status, answer, err := s.callAPI(ctx, s.reportClient, maxReportAnswer, apiReportPath, reportRequest{s.instanceID, live, ended})
	if err != nil {
		return nil, err
	}
	if status != http.StatusOK {
		return nil, fmt.Errorf("the API answered %d", status)
	}
	var decided reportAnswer
	if err := json.Unmarshal(answer, &decided); err != nil {
		return nil, err
	}
	return decided.Closed, nil
}

// serveServer answers the internal API's /server/{serverId}/… paths: DELETE …/session closes the Server's sessions
// on this gateway (only ?session=<id> when given), and * …/agent/{path} is sent to agent:80/{path} on its session.
func (s *Server) serveServer(response http.ResponseWriter, request *http.Request, serverID, rest string) {
	if rest == "/session" {
		if request.Method != http.MethodDelete {
			response.Header().Set("Allow", http.MethodDelete)
			http.Error(response, "Method not allowed.", http.StatusMethodNotAllowed)
			return
		}
		query := request.URL.Query()
		sessionID, gateway := query.Get("session"), query.Get("gateway")
		if sessionID != "" && !serverIDPattern.MatchString(sessionID) {
			http.Error(response, "Invalid session.", http.StatusBadRequest)
			return
		}
		// A close meant for another gateway that shares this URL by mistake is refused, so the API learns it.
		if gateway != "" && gateway != s.instanceID {
			http.Error(response, "This is another gateway.", http.StatusConflict)
			return
		}
		writeJSON(response, http.StatusOK, map[string]int{"closed": s.sessions.closeServer(serverID, sessionID)})
		return
	}
	path, ok := strings.CutPrefix(rest, "/agent")
	if !ok || !strings.HasPrefix(path, "/") || strings.Contains(path, "..") {
		http.NotFound(response, request)
		return
	}
	session := s.sessions.current(serverID)
	if session == nil {
		response.Header().Set("Retry-After", "3")
		http.Error(response, "Server Agent is offline.", http.StatusServiceUnavailable)
		return
	}
	request.URL.Path = path
	request.URL.RawPath = ""
	request.RequestURI = ""
	request.Header.Del("Authorization")
	stripInternalHeaders(request.Header)
	session.proxy.ServeHTTP(response, request)
}

func parseServerPath(requestPath string) (serverID, rest string, ok bool) {
	remainder, found := strings.CutPrefix(requestPath, "/server/")
	if !found || len(remainder) < 36 {
		return "", "", false
	}
	serverID, rest = remainder[:36], remainder[36:]
	return serverID, rest, serverIDPattern.MatchString(serverID) && strings.HasPrefix(rest, "/")
}

// internalPath says whether a public request names the API's gateway-only routes in any spelling: the API and the
// proxies in front of it may clean "//internal" or "/x/../internal" into them.
func internalPath(requestPath string) bool {
	cleaned := path.Clean("/" + requestPath)
	return cleaned == "/internal" || strings.HasPrefix(cleaned, "/internal/")
}

// privateInstanceURL is the rule the API holds a session's gateway URL to before it sends the gateway key there
// (privateGatewayUrl in src/server/compute/compute-transport.service.ts): plain http://, a loopback or private
// address or a private name, and nothing but a host and port.
func privateInstanceURL(raw string) bool {
	parsed, err := url.Parse(raw)
	if err != nil || parsed.Scheme != "http" || parsed.User != nil || parsed.RawQuery != "" || parsed.Fragment != "" ||
		(parsed.Path != "" && parsed.Path != "/") {
		return false
	}
	host := strings.ToLower(parsed.Hostname())
	if host == "localhost" || host == "fastploy-agent-gateway" || strings.HasSuffix(host, ".internal") {
		return true
	}
	address, err := netip.ParseAddr(host)
	return err == nil && (address.IsLoopback() || address.IsPrivate())
}

func writeJSON(response http.ResponseWriter, status int, body any) {
	response.Header().Set("Content-Type", "application/json")
	response.Header().Set("Cache-Control", "no-store")
	response.WriteHeader(status)
	_ = json.NewEncoder(response).Encode(body)
}

func newSessionID() (string, error) {
	var id [16]byte
	if _, err := rand.Read(id[:]); err != nil {
		return "", err
	}
	id[6] = id[6]&0x0f | 0x40
	id[8] = id[8]&0x3f | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", id[0:4], id[4:6], id[6:8], id[8:10], id[10:16]), nil
}

// limitKey is what a limit counts an address as: an IPv4 address itself (also mapped into IPv6), and an IPv6 address
// by its /64, which one subscriber usually holds whole and could otherwise walk through (as rateLimitAddress in
// src/server/utils/client-address.utils.ts counts for the API).
func limitKey(address string) string {
	parsed, err := netip.ParseAddr(address)
	if err != nil {
		return address
	}
	parsed = parsed.Unmap().WithZone("")
	if parsed.Is4() {
		return parsed.String()
	}
	prefix, _ := parsed.Prefix(64)
	return prefix.String()
}

// maxTrackedAddresses bounds the addresses one limiter counts in a window, a few megabytes: past it, the addresses not
// counted yet share one count of overflowFactor times the limit of one, so a flood of addresses neither grows the
// table nor locks every reconnecting Agent out until the next window. The gateway's bound on the sessions it asks the
// API about (MaxOpening) still holds whatever passes.
const (
	maxTrackedAddresses = 100_000
	overflowFactor      = 100
)

// addressLimiter counts requests per address in fixed windows. The gateway has no database, and a challenge is
// stateless by design, so each gateway counts its own; the API limits each Server's sessions in PostgreSQL.
type addressLimiter struct {
	mu            sync.Mutex
	limit         int
	window        time.Duration
	start         time.Time
	counts        map[string]int
	maxAddresses  int
	overflow      int
	overflowLimit int
}

func newAddressLimiter(limit int, window time.Duration) *addressLimiter {
	return &addressLimiter{limit: limit, window: window, counts: map[string]int{}, maxAddresses: maxTrackedAddresses,
		overflowLimit: limit * overflowFactor}
}

func (l *addressLimiter) allow(address string, now time.Time) bool {
	key := limitKey(address)
	l.mu.Lock()
	defer l.mu.Unlock()
	if now.Sub(l.start) >= l.window {
		l.start, l.counts, l.overflow = now, map[string]int{}, 0
	}
	count, counted := l.counts[key]
	if !counted && len(l.counts) >= l.maxAddresses {
		if l.overflow >= l.overflowLimit {
			return false
		}
		l.overflow++
		return true
	}
	if count >= l.limit {
		return false
	}
	l.counts[key] = count + 1
	return true
}
