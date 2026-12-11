package gateway

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/fastploy/fastploy/agent/internal/identity"
	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	fpruntime "github.com/fastploy/fastploy/agent/internal/runtime"
	"github.com/gorilla/websocket"
	"github.com/rancher/remotedialer"
)

const (
	// slowRate, in bytes a second, is a real Server's uplink that 15 MB take half a minute to cross.
	slowRate      = 450_000
	transferBytes = 15_000_000
	// linkBuffer is what each connection may have under way in one direction, as the socket buffers of a Server, of
	// Cloudflare and of cloudflared hold together: 23 seconds of the slow link.
	linkBuffer = 10 << 20
	linkPacket = 16 << 10
	// beatEvery is shorter than a real Agent's 15 seconds, so a test sees several heartbeats.
	beatEvery = 2 * time.Second
)

// slowLink is the network between one Server and the gateway: every connection through it shares one rate in each
// direction, packet by packet, and each packet takes delay to arrive.
type slowLink struct {
	url      string
	delay    time.Duration
	up, down *linkDirection
}

type linkDirection struct {
	mu   sync.Mutex
	rate int
	free time.Time
	// dead is closed once the sending end is gone: what is under way still arrives, and nothing after it.
	dead chan struct{}
}

func newLinkDirection(rate int) *linkDirection {
	return &linkDirection{rate: rate, dead: make(chan struct{})}
}

// departs is when a packet of size bytes has left for the other end, behind every packet that asked before it.
func (d *linkDirection) departs(size int) time.Time {
	d.mu.Lock()
	defer d.mu.Unlock()
	if now := time.Now(); d.free.Before(now) {
		d.free = now
	}
	d.free = d.free.Add(time.Duration(size) * time.Second / time.Duration(d.rate))
	return d.free
}

type linkChunk struct {
	data    []byte
	arrives time.Time
}

func newSlowLink(t *testing.T, gateway *testGateway, rate int, delay time.Duration) *slowLink {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	link := &slowLink{url: "http://" + listener.Addr().String(), delay: delay,
		up: newLinkDirection(rate), down: newLinkDirection(rate)}
	ctx, stop := context.WithCancel(context.Background())
	t.Cleanup(func() {
		stop()
		_ = listener.Close()
	})
	target := strings.TrimPrefix(gateway.publicURL, "http://")
	go func() {
		for {
			server, err := listener.Accept()
			if err != nil {
				return
			}
			control, err := net.Dial("tcp", target)
			if err != nil {
				_ = server.Close()
				continue
			}
			context.AfterFunc(ctx, func() { _, _ = server.Close(), control.Close() })
			go link.carry(ctx, link.up, server, control)
			go link.carry(ctx, link.down, control, server)
		}
	}()
	return link
}

// carry takes what from sends into the connection's buffer, and hands it to to at the link's rate.
func (l *slowLink) carry(ctx context.Context, direction *linkDirection, from, to net.Conn) {
	queue := make(chan linkChunk, linkBuffer/linkPacket)
	go l.buffer(ctx, direction, from, queue)
	defer to.Close()
	for chunk := range queue {
		arrives := direction.departs(len(chunk.data))
		if chunk.arrives.After(arrives) {
			arrives = chunk.arrives
		}
		select {
		case <-time.After(time.Until(arrives)):
		case <-ctx.Done():
			return
		}
		if _, err := to.Write(chunk.data); err != nil {
			return
		}
	}
}

func (l *slowLink) buffer(ctx context.Context, direction *linkDirection, from net.Conn, queue chan<- linkChunk) {
	defer close(queue)
	for {
		packet := make([]byte, linkPacket)
		n, err := from.Read(packet)
		select {
		case <-direction.dead:
			// A Server without power closes nothing: the other end is left waiting.
			<-ctx.Done()
			return
		default:
		}
		if n > 0 {
			select {
			case queue <- linkChunk{packet[:n], time.Now().Add(l.delay)}:
			case <-ctx.Done():
				return
			}
		}
		if err != nil {
			return
		}
	}
}

// controlPlane answers an Agent's heartbeats as the API does, and keeps when each arrived.
type controlPlane struct {
	mu         sync.Mutex
	heartbeats []time.Time
}

func (c *controlPlane) ServeHTTP(response http.ResponseWriter, request *http.Request) {
	var report v1.RuntimeReport
	body, _ := io.ReadAll(request.Body)
	if v1.Decode(body, &report) == nil && report.Kind == v1.RuntimeReportHeartbeat {
		c.mu.Lock()
		c.heartbeats = append(c.heartbeats, time.Now())
		c.mu.Unlock()
	}
	answer, _ := v1.Encode(v1.RuntimeRecorded{Lease: &v1.LeaseAnswer{Epochs: []v1.OwnershipEpoch{}}})
	_, _ = response.Write(answer)
}

func (c *controlPlane) last() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.heartbeats[len(c.heartbeats)-1]
}

// slowServer is a Server behind a slow link: the Agent's real session, its real heartbeats and lease, and a handler
// with the streams the control plane opens through the session.
type slowServer struct {
	testServer
	gateway *testGateway
	link    *slowLink
	api     *fakeAPI
	plane   *controlPlane
	session string
	// written is what the Agent's handler wrote to /endless.
	written atomic.Int64

	mu sync.Mutex
	// roundTrips are how long each answered heartbeat took.
	roundTrips []time.Duration
}

func startSlowServer(t *testing.T, rate int, delay time.Duration) *slowServer {
	t.Helper()
	slow := &slowServer{api: newFakeAPI(t), plane: &controlPlane{}}
	slow.api.agents = slow.plane
	slow.gateway = startGatewayWith(t, slow.api, Config{})
	slow.join(t, rate, delay)
	return slow
}

// join connects a Server to the gateway over a link of its own.
func (s *slowServer) join(t *testing.T, rate int, delay time.Duration) {
	t.Helper()
	s.testServer = enrollServer(t, s.api)
	s.link = newSlowLink(t, s.gateway, rate, delay)
	agent := runAgentAt(t, s.link.url, s.testServer, http.HandlerFunc(s.serve))
	s.session = agent.welcomed(t, s.gateway, 10*time.Second).SessionID
	s.beat(t)
}

// beat runs the Agent's Reporter with a lease over the link, as agentrun does.
func (s *slowServer) beat(t *testing.T) {
	t.Helper()
	client, err := identity.NewClient(s.link.url, "agents.fastploy.test")
	if err != nil {
		t.Fatal(err)
	}
	started := time.Now()
	lease := &fpruntime.Lease{Self: s.ID, Boot: "boot", Directory: t.TempDir(),
		Clock: func() time.Duration { return time.Since(started) }}
	if err := lease.Load(); err != nil {
		t.Fatal(err)
	}
	journal, err := fpruntime.OpenJournal(t.TempDir(), nil)
	if err != nil {
		t.Fatal(err)
	}
	reporter := &fpruntime.Reporter{Journal: journal, Lease: lease, Every: beatEvery, Retry: time.Second,
		Recorder: &fpruntime.Recorder{Journal: journal,
			Observe: func() v1.RuntimeContainers { return v1.RuntimeContainers{Healthy: true} }},
		Pressure: func() v1.RuntimePressure { return v1.RuntimePressure{} },
		Post: func(ctx context.Context, body []byte) ([]byte, error) {
			sent := time.Now()
			answer, err := client.SignedPost(ctx, s.id, s.ID, "/v1/reports/runtime", body)
			if err == nil {
				s.mu.Lock()
				s.roundTrips = append(s.roundTrips, time.Since(sent))
				s.mu.Unlock()
			}
			return answer, err
		}}
	welcomed := make(chan struct{})
	close(welcomed)
	ctx, stop := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		reporter.Run(ctx, welcomed)
	}()
	t.Cleanup(func() {
		stop()
		<-done
		_ = journal.Close()
	})
}

func (s *slowServer) serve(response http.ResponseWriter, request *http.Request) {
	switch request.URL.Path {
	case "/archive":
		_, _ = io.CopyN(response, zeroes{}, transferBytes)
	case "/endless":
		_, _ = io.Copy(io.MultiWriter(response, counter{&s.written}), zeroes{})
	case "/blob":
		if read, _ := io.Copy(io.Discard, request.Body); read != transferBytes {
			http.Error(response, "cut short", http.StatusBadRequest)
		}
	case "/terminal":
		echo(response, request)
	}
}

func echo(response http.ResponseWriter, request *http.Request) {
	ws, err := (&websocket.Upgrader{}).Upgrade(response, request, nil)
	if err != nil {
		return
	}
	defer ws.Close()
	for {
		kind, data, err := ws.ReadMessage()
		if err != nil || ws.WriteMessage(kind, data) != nil {
			return
		}
	}
}

type zeroes struct{}

func (zeroes) Read(p []byte) (int, error) { clear(p); return len(p), nil }

type counter struct{ n *atomic.Int64 }

func (c counter) Write(p []byte) (int, error) { c.n.Add(int64(len(p))); return len(p), nil }

func (s *slowServer) request(ctx context.Context, method, path string, body io.Reader) (*http.Response, error) {
	request, err := http.NewRequestWithContext(ctx, method, s.gateway.internalURL+"/server/"+s.ID+"/agent"+path, body)
	if err != nil {
		return nil, err
	}
	request.Header.Set("Authorization", "Bearer "+s.gateway.key)
	response, err := http.DefaultClient.Do(request)
	if err == nil && response.StatusCode != http.StatusOK {
		_ = response.Body.Close()
		return nil, fmt.Errorf("%s answered %d", path, response.StatusCode)
	}
	return response, err
}

// download reads /archive to its end and answers how many bytes came.
func (s *slowServer) download() (int64, error) {
	response, err := s.request(context.Background(), http.MethodGet, "/archive", nil)
	if err != nil {
		return 0, err
	}
	defer response.Body.Close()
	return io.Copy(io.Discard, response.Body)
}

// upload sends a blob and answers how many bytes the Agent confirmed.
func (s *slowServer) upload() (int64, error) {
	response, err := s.request(context.Background(), http.MethodPut, "/blob", bytes.NewReader(make([]byte, transferBytes)))
	if err != nil {
		return 0, err
	}
	return transferBytes, response.Body.Close()
}

// typeKeys types into a terminal on the Server every 200 ms until done closes, and answers how long each key took to
// be echoed. A terminal that broke answers what it had.
func (s *slowServer) typeKeys(t *testing.T, done <-chan struct{}) []time.Duration {
	t.Helper()
	ws, _, err := websocket.DefaultDialer.Dial(
		"ws"+strings.TrimPrefix(s.gateway.internalURL, "http")+"/server/"+s.ID+"/agent/terminal",
		http.Header{"Authorization": {"Bearer " + s.gateway.key}})
	if err != nil {
		t.Errorf("the terminal did not open: %v", err)
		return nil
	}
	defer ws.Close()
	var echoes []time.Duration
	ticker := time.NewTicker(200 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case <-done:
			return echoes
		case <-ticker.C:
		}
		typed := time.Now()
		err := ws.WriteMessage(websocket.BinaryMessage, []byte("k"))
		if err == nil {
			_, _, err = ws.ReadMessage()
		}
		if err != nil {
			t.Errorf("the terminal broke: %v", err)
			return echoes
		}
		echoes = append(echoes, time.Since(typed))
	}
}

// checkKeys fails when half of the keys took longer to be echoed than a person would go on typing for.
func checkKeys(t *testing.T, echoes []time.Duration) {
	t.Helper()
	if len(echoes) == 0 {
		t.Error("no key was echoed")
		return
	}
	slices.Sort(echoes)
	middle, worst := echoes[len(echoes)/2], echoes[len(echoes)-1]
	t.Logf("%d keys, echoed after %s in the middle and %s at worst", len(echoes), middle.Round(time.Millisecond),
		worst.Round(time.Millisecond))
	if middle > 3*time.Second {
		t.Errorf("half of the keys were echoed only after %s", middle)
	}
}

// checkHealthy fails unless the Server kept its first session and its heartbeats renewed the lease in time.
func (s *slowServer) checkHealthy(t *testing.T) {
	t.Helper()
	if current := s.gateway.sessions.current(s.ID); current == nil || current.id != s.session || s.api.reported(s.session) {
		t.Error("the session ended")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.roundTrips) < 5 {
		t.Errorf("only %d heartbeats were answered", len(s.roundTrips))
		return
	}
	slowest := slices.Max(s.roundTrips)
	t.Logf("%d heartbeats, the slowest answered after %s", len(s.roundTrips), slowest.Round(time.Millisecond))
	// An Agent's heartbeat leaves every 15 seconds and the lease runs 90.
	if slowest > 15*time.Second {
		t.Errorf("a heartbeat was answered only after %s", slowest)
	}
}

func TestASlowLinkCarriesALongTransferBesideTheSessionsControl(t *testing.T) {
	t.Parallel()
	for name, transfer := range map[string]func(*slowServer) (int64, error){
		"a Volume's download":               (*slowServer).download,
		"an image's copy into the registry": (*slowServer).upload,
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			slow := startSlowServer(t, slowRate, 20*time.Millisecond)
			done, echoes := make(chan struct{}), make(chan []time.Duration, 1)
			go func() { echoes <- slow.typeKeys(t, done) }()
			started := time.Now()
			moved, err := transfer(slow)
			t.Logf("%d bytes in %s", moved, time.Since(started).Round(time.Millisecond))
			close(done)
			if err != nil || moved != transferBytes {
				t.Errorf("the transfer ended after %d bytes: %v", moved, err)
			}
			checkKeys(t, <-echoes)
			slow.checkHealthy(t)
		})
	}
}

func TestALinkSaturatedBothWaysKeepsTheSession(t *testing.T) {
	t.Parallel()
	slow := startSlowServer(t, slowRate, 20*time.Millisecond)
	ctx, stop := context.WithCancel(context.Background())
	var streams sync.WaitGroup
	var down, up atomic.Int64
	streams.Go(func() {
		if response, err := slow.request(ctx, http.MethodGet, "/endless", nil); err == nil {
			_, _ = io.Copy(counter{&down}, response.Body)
			_ = response.Body.Close()
		}
	})
	streams.Go(func() {
		if response, err := slow.request(ctx, http.MethodPut, "/blob", io.TeeReader(zeroes{}, counter{&up})); err == nil {
			_ = response.Body.Close()
		}
	})
	done := make(chan struct{})
	time.AfterFunc(30*time.Second, func() { close(done) })
	checkKeys(t, slow.typeKeys(t, done))
	slow.checkHealthy(t)
	t.Logf("in 30 seconds %d bytes came and %d went", down.Load(), up.Load())
	if least := int64(5 * slowRate); down.Load() < least || up.Load() < least {
		t.Errorf("less than %d bytes in 30 seconds", least)
	}
	stop()
	streams.Wait()
}

func TestAServerLostDuringATransferIsNoticedAsFastAsAnIdleOne(t *testing.T) {
	t.Parallel()
	for name, transfers := range map[string]bool{"idle": false, "during a transfer": true} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			slow := startSlowServer(t, slowRate, 20*time.Millisecond)
			if transfers {
				response, err := slow.request(context.Background(), http.MethodGet, "/endless", nil)
				if err != nil {
					t.Fatal(err)
				}
				defer response.Body.Close()
				// The link is full of what the Server sent when it loses power.
				if _, err := io.CopyN(io.Discard, response.Body, 4*slowRate); err != nil {
					t.Fatal(err)
				}
				go func() { _, _ = io.Copy(io.Discard, response.Body) }()
			}
			eventually(t, 10*time.Second, "a heartbeat arrives", func() bool {
				slow.mu.Lock()
				defer slow.mu.Unlock()
				return len(slow.roundTrips) > 0
			})
			close(slow.link.up.dead)
			close(slow.link.down.dead)
			lost := time.Now()
			eventually(t, 60*time.Second, "the API hears the session ended", func() bool { return slow.api.reported(slow.session) })
			took := time.Since(lost)
			t.Logf("the session ended %s after the Server was lost, its last heartbeat %s after", took.Round(time.Millisecond),
				slow.plane.last().Sub(lost).Round(time.Millisecond))
			// SilentAfter, the check at most a quarter of it later, and what was under way when the Server was lost.
			if took > 27*time.Second {
				t.Errorf("noticed only after %s", took)
			}
			if slow.gateway.sessions.current(slow.ID) != nil {
				t.Error("the lost Server still holds a session")
			}
		})
	}
}

func TestAReaderThatStopsHoldsUpNothingElse(t *testing.T) {
	t.Parallel()
	const rate = 20_000_000
	slow := startSlowServer(t, rate, 5*time.Millisecond)
	stuck, err := slow.request(context.Background(), http.MethodGet, "/endless", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer stuck.Body.Close()
	var written int64
	eventually(t, 60*time.Second, "the stream nobody reads stands still", func() bool {
		before := slow.written.Load()
		<-time.After(time.Second)
		written = slow.written.Load()
		return written > 0 && written == before
	})
	t.Logf("%d bytes wait for the reader that stopped", written)
	if written > remotedialer.MaxUnread {
		t.Errorf("%d bytes wait, more than %d", written, remotedialer.MaxUnread)
	}

	neighbour := &slowServer{api: slow.api, plane: slow.plane, gateway: slow.gateway}
	neighbour.join(t, rate, 5*time.Millisecond)
	for name, server := range map[string]*slowServer{"the same Server": slow, "another Server": neighbour} {
		started := time.Now()
		moved, err := server.download()
		t.Logf("%s sent %d bytes in %s beside it", name, moved, time.Since(started).Round(time.Millisecond))
		if err != nil || moved != transferBytes {
			t.Errorf("%s sent %d bytes: %v", name, moved, err)
		}
	}
	if slow.gateway.sessions.current(slow.ID) == nil || slow.api.reported(slow.session) {
		t.Error("the session ended")
	}
}
