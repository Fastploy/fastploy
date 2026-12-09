package agentrun

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/fastploy/fastploy/agent/internal/bundle"
	"github.com/fastploy/fastploy/agent/internal/identity"
	"github.com/fastploy/fastploy/agent/internal/release"
	fpruntime "github.com/fastploy/fastploy/agent/internal/runtime"
	"github.com/fastploy/fastploy/agent/internal/update"
)

// oldAgent is the live binary before an update: the running Agent 0.62.0.
var oldAgent = []byte("fastploy-agent 0.62.0\n")

// server is a Server whose Agent updates itself: its binary, its update's files and a systemctl that stands for
// systemd. Restarting fastploy-agent.service stops the running Agent and starts the one whose binary is now live; the
// supervisor's unit runs Supervise as fastploy-agent-update@<version>.service would.
type server struct {
	t         *testing.T
	enrolled  *enrolled
	paths     update.Paths
	store     bundle.Store
	journal   string
	newBinary []byte
	// newAgentURL is where the new Agent reaches the control plane; empty for a new Agent that never starts.
	newAgentURL string
	within      time.Duration
	// confirmAfter is how long the new Agent waits for a welcome before it confirms over HTTPS.
	confirmAfter time.Duration
	// unit is the installed fastploy-agent-update@.service, without which the Agent does not name the update.
	unit string

	mu          sync.Mutex
	stop        context.CancelFunc
	done        chan error
	supervisors sync.WaitGroup
	supervising bool
}

func newServer(t *testing.T, e *enrolled) *server {
	t.Helper()
	root := t.TempDir()
	s := &server{t: t, enrolled: e, journal: filepath.Join(root, "journal"), newAgentURL: e.gatewayURL,
		paths:  update.Paths{Binary: filepath.Join(root, "bin", "fastploy-agent"), Directory: filepath.Join(root, "agent")},
		store:  bundle.Store{Directory: filepath.Join(root, "bundle")},
		within: update.ConfirmWithin, confirmAfter: 30 * time.Second}
	if err := os.MkdirAll(filepath.Dir(s.paths.Binary), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(s.paths.Binary, oldAgent, 0o755); err != nil {
		t.Fatal(err)
	}
	s.unit = filepath.Join(root, "fastploy-agent-update@.service")
	if err := os.WriteFile(s.unit, update.Unit, 0o644); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		s.halt()
		s.supervisors.Wait()
	})
	return s
}

// start runs the Agent of version, reaching the control plane at agentsURL: the enrolled identity's own, or a copy of
// that identity with another agents URL.
func (s *server) start(version, agentsURL string) {
	directory := s.enrolled.directory
	if agentsURL != s.enrolled.gatewayURL {
		if directory = s.identityAt(agentsURL); directory == "" {
			return
		}
	}
	ctx, stop := context.WithCancel(context.Background())
	done := make(chan error, 1)
	s.mu.Lock()
	s.stop, s.done = stop, done
	s.mu.Unlock()
	go func() {
		done <- Run(ctx, Config{IdentityDirectory: directory, JournalDirectory: s.journal,
			SignedHost: s.enrolled.agentsHost, Version: version, Commit: "0000000", Security: s.enrolled.host.host(s.t),
			Facts: fakeFacts(s.t), Update: &s.paths, Bundle: &s.store, ReleaseKeys: s.enrolled.releaseKey,
			Systemctl: s.systemctl, ConfirmAfter: s.confirmAfter, UpdateUnit: s.unit})
	}()
}

// identityAt is a copy of the enrolled identity whose server.json names agentsURL, or "" when it cannot be made. It
// runs where systemd would restart the Agent, outside the test's goroutine, so it reports with Errorf.
func (s *server) identityAt(agentsURL string) string {
	directory := filepath.Join(s.t.TempDir(), "identity")
	err := os.Mkdir(directory, 0o700)
	for _, name := range []string{"ed25519.key", "x25519.key"} {
		var data []byte
		if err == nil {
			data, err = os.ReadFile(filepath.Join(s.enrolled.directory, name))
		}
		if err == nil {
			err = os.WriteFile(filepath.Join(directory, name), data, 0o600)
		}
	}
	var server identity.Server
	if err == nil {
		server, err = identity.LoadServer(s.enrolled.directory)
	}
	if err == nil {
		server.AgentsURL = agentsURL
		err = identity.SaveServer(directory, server)
	}
	if err != nil {
		s.t.Errorf("the identity at %s: %v", agentsURL, err)
		return ""
	}
	return directory
}

// halt stops the running Agent, as systemd stops its unit.
func (s *server) halt() {
	s.mu.Lock()
	stop, done := s.stop, s.done
	s.stop, s.done = nil, nil
	s.mu.Unlock()
	if stop == nil {
		return
	}
	stop()
	if err := <-done; err != nil {
		s.t.Errorf("the Agent stopped with %v", err)
	}
}

func (s *server) systemctl(_ context.Context, args ...string) error {
	switch args[0] {
	case "start":
		s.mu.Lock()
		defer s.mu.Unlock()
		if !s.supervising {
			s.supervising = true
			version := strings.TrimSuffix(strings.TrimPrefix(args[2], "fastploy-agent-update@"), ".service")
			supervisor := &update.Updater{Paths: s.paths, Systemctl: s.systemctl, Now: time.Now,
				Pause: 50 * time.Millisecond, Within: s.within}
			s.supervisors.Go(func() {
				if err := supervisor.Supervise(context.Background(), version); err != nil {
					s.t.Errorf("supervise: %v", err)
				}
			})
		}
	case "restart":
		// systemd restarts the unit apart from the supervisor that asked for it.
		go func() {
			s.halt()
			live, err := os.ReadFile(s.paths.Binary)
			switch {
			case err != nil:
				s.t.Error(err)
			case bytes.Equal(live, oldAgent):
				s.start("0.62.0", s.enrolled.gatewayURL)
			case !bytes.Equal(live, s.newBinary):
				s.t.Errorf("the live binary is %q", live)
			case s.newAgentURL != "":
				s.start(s.enrolled.releaseVersion, s.newAgentURL)
			}
		}()
	}
	return nil
}

// update queues the release's Agent for this Server and sends it, as managed maintenance does. The new binary is known
// before the item is sent, since the swap may come before the step answers.
func (s *server) update() {
	s.newBinary = []byte("fastploy-agent " + s.enrolled.releaseVersion + " " + runtime.GOARCH + "\n")
	var answer struct {
		Binary string `json:"binary"`
	}
	arrange(s.t, "v1/work/update", map[string]string{"serverId": s.enrolled.serverID, "architecture": runtime.GOARCH},
		&answer)
	if binary, err := base64.StdEncoding.DecodeString(answer.Binary); err != nil || !bytes.Equal(binary, s.newBinary) {
		s.t.Fatalf("the release's binary is %q, %v", binary, err)
	}
}

// updated waits for the update's task to end in status and returns the control plane's state.
func (s *server) updated(status string) workState {
	s.t.Helper()
	var state workState
	eventually(s.t, 45*time.Second, "the update ends "+status, func() bool {
		state = s.enrolled.state(s.t)
		return len(state.Updates) == 1 && state.Updates[0].Status == status
	})
	return state
}

func (s *server) live() []byte {
	data, _ := os.ReadFile(s.paths.Binary)
	return data
}

func outputOf(state workState, kind string) string {
	for _, item := range state.Work {
		if item.Kind == kind && item.Output != nil {
			return *item.Output
		}
	}
	return ""
}

func TestContractAnUpdateConfirmsThroughTheSession(t *testing.T) {
	e := enroll(t)
	s := newServer(t, e)
	s.start("0.62.0", e.gatewayURL)
	e.waitForSession(t)
	s.update()
	state := s.updated("SUCCEEDED")
	if *state.AgentVersion != "0.63.0" || !bytes.Equal(s.live(), s.newBinary) ||
		outputOf(state, "update") != "Agent 0.63.0 confirmed through the session." {
		t.Fatalf("%+v, live %q", state, s.live())
	}
}

// blocking is the agents URL with the session refused, as when the gateway cannot take it: signed requests still go
// through.
func blocking(t *testing.T, gatewayURL string) string {
	t.Helper()
	target, err := url.Parse(gatewayURL)
	if err != nil {
		t.Fatal(err)
	}
	proxy := httputil.NewSingleHostReverseProxy(target)
	server := httptest.NewServer(http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		if request.URL.Path == "/v1/challenge" || request.URL.Path == "/v1/session" {
			http.Error(response, `{"error":"blocked"}`, http.StatusServiceUnavailable)
			return
		}
		proxy.ServeHTTP(response, request)
	}))
	t.Cleanup(server.Close)
	return server.URL
}

func TestContractAnUpdateConfirmsOverHTTPSWithTheSessionBlocked(t *testing.T) {
	e := enroll(t)
	s := newServer(t, e)
	s.newAgentURL, s.confirmAfter = blocking(t, e.gatewayURL), 2*time.Second
	s.start("0.62.0", e.gatewayURL)
	e.waitForSession(t)
	s.update()
	state := s.updated("SUCCEEDED")
	if *state.AgentVersion != "0.63.0" || !bytes.Equal(s.live(), s.newBinary) ||
		outputOf(state, "update") != "Agent 0.63.0 confirmed through HTTPS." {
		t.Fatalf("%+v, live %q", state, s.live())
	}
}

func TestContractAnUpdateThatNeverConfirmsIsRolledBack(t *testing.T) {
	e := enroll(t)
	s := newServer(t, e)
	// A new Agent that never starts, as a build that crashes at once; the supervisor waits 3 seconds, not 90.
	s.newAgentURL, s.within = "", 3*time.Second
	s.start("0.62.0", e.gatewayURL)
	e.waitForSession(t)
	s.update()
	state := s.updated("ROLLED_BACK")
	want := "Agent 0.63.0 did not confirm within 3 seconds, so Agent 0.62.0 was restored."
	if state.Updates[0].LastError == nil || *state.Updates[0].LastError != want || !bytes.Equal(s.live(), oldAgent) {
		t.Fatalf("%+v, live %q", state, s.live())
	}
	eventually(t, 15*time.Second, "the restored Agent's session opens", func() bool {
		return e.state(t).OpenSessions == 1
	})
	if version := e.state(t).AgentVersion; *version != "0.62.0" {
		t.Fatalf("the control plane sees Agent %s", *version)
	}
}

func TestContractTheServerBundleIsInstalledFromTheRelease(t *testing.T) {
	e := enroll(t)
	s := newServer(t, e)
	s.start("0.62.0", e.gatewayURL)
	var state workState
	eventually(t, 30*time.Second, "the Server bundle is installed", func() bool {
		state = e.state(t)
		return state.BundleVersion != nil && *state.BundleVersion == e.releaseVersion
	})
	installed, err := s.store.Installed()
	if err != nil || installed == nil || installed.Version != e.releaseVersion {
		t.Fatalf("installed %+v %v", installed, err)
	}
	// The runtime the bundle pins is setup/server-bundle's, as tools/server-bundle.mjs builds it.
	raw, err := os.ReadFile(filepath.Join(s.store.Directory, installed.Version, "bundle.json"))
	if err != nil {
		t.Fatal(err)
	}
	stored, err := bundle.Parse(raw, release.BundlePin{Version: installed.Version, SHA256: installed.SHA256})
	if err != nil {
		t.Fatal(err)
	}
	var base struct {
		Runtime map[string]struct {
			Version string `json:"version"`
		} `json:"runtime"`
	}
	source, err := os.ReadFile("../../../setup/server-bundle/bundle.base.json")
	if err == nil {
		err = json.Unmarshal(source, &base)
	}
	if err != nil || stored.Runtime.Containerd.Version != base.Runtime["containerd"].Version ||
		stored.Runtime.Runc.Version != base.Runtime["runc"].Version || stored.Runtime.Init.Version != installed.Version {
		t.Fatalf("the runtime %+v is not setup/server-bundle's %+v: %v", stored.Runtime, base.Runtime, err)
	}
	if output := outputOf(state, "bundle.apply"); output != "Server bundle 0.63.0 installed." {
		t.Fatalf("output %q", output)
	}
	// The runtime's programs for this Server's architecture came with it, each checked against the bundle's pin, and
	// are what install step 8 puts in place.
	directory, _, err := s.store.Source(runtime.GOARCH)
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range append(fpruntime.Binaries, "fastploy-proxy") {
		program, err := os.ReadFile(filepath.Join(directory, name))
		if want := name; err != nil || string(program) != want {
			t.Fatalf("%s is %q, not %q: %v", name, program, want, err)
		}
	}
}
