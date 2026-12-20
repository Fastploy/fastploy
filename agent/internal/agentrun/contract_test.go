package agentrun

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/netip"
	"os"
	"path/filepath"
	"runtime"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/fastploy/fastploy/agent/internal/bundle"
	"github.com/fastploy/fastploy/agent/internal/facts"
	"github.com/fastploy/fastploy/agent/internal/gateway"
	"github.com/fastploy/fastploy/agent/internal/hostpolicy"
	"github.com/fastploy/fastploy/agent/internal/identity"
	"github.com/fastploy/fastploy/agent/internal/keyremoval"
	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	"github.com/fastploy/fastploy/agent/internal/release"
	"github.com/fastploy/fastploy/agent/internal/securitywork"
	"github.com/fastploy/fastploy/agent/internal/update"
	"github.com/fastploy/fastploy/agent/internal/work"
)

// The TestContract tests run the real Agent (Run, with its session, its work journal and its security work on a fake
// host) through a real gateway against the control plane's real handlers and PostgreSQL.
// src/__tests__/integration/app/api/agent-protocol-v1.integration.spec.ts serves them, builds this package's tests and
// runs each one with FASTPLOY_CONTRACT_URL set; elsewhere they skip. Its /__contract/<step> endpoints arrange and read
// the control plane's state, and stand in for the worker that delivers new work on fastploy_node_work.

func contractURL(t *testing.T) string {
	t.Helper()
	url := os.Getenv("FASTPLOY_CONTRACT_URL")
	if url == "" {
		t.Skip("runs from the control plane's agent-protocol-v1.integration.spec.ts")
	}
	return url
}

func arrange(t *testing.T, step string, input, result any) {
	t.Helper()
	body, err := json.Marshal(input)
	if err != nil {
		t.Fatal(err)
	}
	response, err := http.Post(contractURL(t)+"/__contract/"+step, "application/json", bytes.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	answer, _ := io.ReadAll(response.Body)
	if response.StatusCode != http.StatusOK {
		t.Fatalf("contract step %s failed with %s: %s", step, response.Status, answer)
	}
	if result != nil {
		if err := json.Unmarshal(answer, result); err != nil {
			t.Fatalf("contract step %s answered %s: %v", step, answer, err)
		}
	}
}

func eventually(t *testing.T, within time.Duration, what string, check func() bool) {
	t.Helper()
	deadline := time.Now().Add(within)
	for !check() {
		if time.Now().After(deadline) {
			t.Fatalf("%s: not within %s", what, within)
		}
		time.Sleep(50 * time.Millisecond)
	}
}

// fakeHost is the Server the security work runs on: it counts what it is asked to do.
type fakeHost struct {
	applied, removed, updates, reports atomic.Int32
}

func (h *fakeHost) host(t *testing.T) *securitywork.Host {
	report, err := os.ReadFile("../securitywork/testdata/collected-report.json")
	if err != nil {
		t.Fatal(err)
	}
	return &securitywork.Host{
		CollectReport: func(context.Context) ([]byte, error) {
			h.reports.Add(1)
			return report, nil
		},
		Apply: func(_ context.Context, desired hostpolicy.Desired) (hostpolicy.Result, error) {
			h.applied.Add(1)
			return hostpolicy.Result{Revision: desired.Revision}, nil
		},
		RemoveKey: func(_ context.Context, request keyremoval.Request) (keyremoval.Result, error) {
			h.removed.Add(1)
			return keyremoval.Result{ID: request.ID, State: "SUCCEEDED", Removed: 1}, nil
		},
		RunUpdate: func(context.Context, string) (string, error) {
			h.updates.Add(1)
			return "upgraded", nil
		},
		PrepareBoot: func(context.Context, string, string) error { return nil },
	}
}

func fakeFacts(t *testing.T) *facts.Host {
	root := t.TempDir()
	for name, content := range map[string]string{
		"etc/os-release":                 "ID=ubuntu\nVERSION_ID=\"26.04\"\n",
		"proc/sys/kernel/osrelease":      "7.0.0-44-generic\n",
		"proc/sys/kernel/random/boot_id": "6f1c2d3e-4b5a-4c7d-8e9f-0a1b2c3d4e5f\n",
		"proc/meminfo":                   "MemTotal: 8122472 kB\n",
	} {
		path := filepath.Join(root, name)
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	return &facts.Host{
		Root:     root,
		Hostname: func() (string, error) { return "contract-vm", nil },
		Addresses: func() (map[string][]netip.Prefix, error) {
			return map[string][]netip.Prefix{"eth0": {netip.MustParsePrefix("192.168.1.20/24")}}, nil
		},
		ClockSynchronized: func(context.Context) bool { return true },
	}
}

// enrolled is a Server enrolled through the real handler, whose identity directory points its Agent at a real
// gateway in front of the contract server.
type enrolled struct {
	serverID   string
	directory  string
	agentsHost string
	gatewayURL string
	// releaseKey signs the contract's release, which its Agents trust instead of Fastploy's key.
	releaseKey     release.Keys
	releaseVersion string
	host           fakeHost
}

func enroll(t *testing.T) *enrolled {
	t.Helper()
	var compute struct {
		SetupCode      string `json:"setupCode"`
		AgentsHost     string `json:"agentsHost"`
		GatewayKey     string `json:"gatewayKey"`
		ReleaseKey     string `json:"releaseKey"`
		ReleaseVersion string `json:"releaseVersion"`
	}
	arrange(t, "v1/compute", nil, &compute)
	directory := filepath.Join(t.TempDir(), "identity")
	id, _, err := identity.LoadOrCreate(directory)
	if err != nil {
		t.Fatal(err)
	}
	client, err := identity.NewClient(contractURL(t)+"/api/agent", compute.AgentsHost)
	if err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile("../../protocol/v1/testdata/enroll.request.json")
	if err != nil {
		t.Fatal(err)
	}
	var request v1.EnrollRequest
	if err := v1.Decode(data, &request); err != nil {
		t.Fatal(err)
	}
	answer, err := client.Enroll(context.Background(), id, compute.SetupCode, request.Facts)
	if err != nil {
		t.Fatal(err)
	}
	gatewayURL := startGateway(t, compute.GatewayKey)
	if err := identity.SaveServer(directory, identity.Server{ServerID: answer.ServerID, ComputeID: answer.ComputeID,
		AgentsURL: gatewayURL, EnrolledAt: time.Now().UTC()}); err != nil {
		t.Fatal(err)
	}
	key, err := base64.StdEncoding.DecodeString(compute.ReleaseKey)
	if err != nil || len(key) != ed25519.PublicKeySize {
		t.Fatalf("release key %q", compute.ReleaseKey)
	}
	return &enrolled{serverID: answer.ServerID, directory: directory, agentsHost: compute.AgentsHost,
		gatewayURL: gatewayURL, releaseKey: release.Keys{key}, releaseVersion: compute.ReleaseVersion}
}

func startGateway(t *testing.T, key string) string {
	t.Helper()
	public, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	internal, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	server, err := gateway.New(gateway.Config{AppUpstreamURL: contractURL(t), GatewayKey: key,
		InstanceURL: "http://" + internal.Addr().String(), ReportInterval: 200 * time.Millisecond})
	if err != nil {
		t.Fatal(err)
	}
	ctx, stop := context.WithCancel(context.Background())
	publicServer := &http.Server{Handler: server.PublicHandler(), ReadHeaderTimeout: 5 * time.Second}
	internalServer := &http.Server{Handler: server.InternalHandler(), ReadHeaderTimeout: 5 * time.Second}
	go func() { _ = publicServer.Serve(public) }()
	go func() { _ = internalServer.Serve(internal) }()
	go server.Run(ctx)
	t.Cleanup(func() {
		stop()
		server.Close()
		_ = publicServer.Close()
		_ = internalServer.Close()
	})
	return "http://" + public.Addr().String()
}

// run starts the Agent until the test ends. wrap, when set, stands between the work runner and the control plane.
func (e *enrolled) run(t *testing.T, wrap func(work.ControlPlane) work.ControlPlane) string {
	t.Helper()
	journal := filepath.Join(t.TempDir(), "journal")
	ctx, stop := context.WithCancel(context.Background())
	done := make(chan error, 1)
	// The Agent's own update and bundle stay in the test's directories, it has no update unit, and nothing runs
	// systemctl.
	paths := update.Paths{Binary: filepath.Join(t.TempDir(), "fastploy-agent"), Directory: t.TempDir()}
	store := bundle.Store{Directory: t.TempDir()}
	go func() {
		done <- Run(ctx, Config{IdentityDirectory: e.directory, JournalDirectory: journal, SignedHost: e.agentsHost,
			Version: "0.62.0", Commit: "0000000", Security: e.host.host(t), Facts: fakeFacts(t), ControlPlane: wrap,
			Update: &paths, UpdateUnit: filepath.Join(t.TempDir(), "unit"), Bundle: &store, ReleaseKeys: e.releaseKey,
			Mesh: testMesh(t), ReadProbes: noProbes,
			Systemctl: func(context.Context, ...string) error { return errors.New("no systemd in the contract") }})
	}()
	t.Cleanup(func() {
		stop()
		if err := <-done; err != nil {
			t.Errorf("the Agent stopped with %v", err)
		}
	})
	return journal
}

type workState struct {
	Work []struct {
		Kind   string  `json:"kind"`
		State  string  `json:"state"`
		Output *string `json:"output"`
		Error  *string `json:"error"`
	} `json:"work"`
	AgentVersion  *string `json:"agentVersion"`
	BundleVersion *string `json:"bundleVersion"`
	Updates       []struct {
		Status    string  `json:"status"`
		LastError *string `json:"lastError"`
	} `json:"updates"`
	KeyRemovals []struct {
		State   string `json:"state"`
		Removed int    `json:"removed"`
	} `json:"keyRemovals"`
	RemovedActivities int     `json:"removedActivities"`
	AppliedRevision   *string `json:"appliedRevision"`
	ReportReceivedAt  *string `json:"reportReceivedAt"`
	OpenSessions      int     `json:"openSessions"`
}

func (e *enrolled) state(t *testing.T) workState {
	t.Helper()
	var state workState
	arrange(t, "v1/work/state", map[string]string{"serverId": e.serverID}, &state)
	return state
}

func (e *enrolled) waitForSession(t *testing.T) {
	t.Helper()
	eventually(t, 15*time.Second, "the Agent's session opens", func() bool { return e.state(t).OpenSessions == 1 })
}

func TestContractWorkGoesThroughTheSessionAndRunsOnce(t *testing.T) {
	server := enroll(t)
	server.run(t, nil)
	server.waitForSession(t)
	// After its welcome the Agent asks for its work: the lockdown, applied once, and a report once it applied it.
	eventually(t, 15*time.Second, "the lockdown is applied and reported on", func() bool {
		state := server.state(t)
		return state.AppliedRevision != nil && state.ReportReceivedAt != nil
	})
	if applied := server.host.applied.Load(); applied != 1 {
		t.Fatalf("applied the lockdown %d times", applied)
	}

	// New work goes through the session as the worker sends it, and a second and third delivery run nothing again.
	arrange(t, "v1/work/key-removal", map[string]string{"serverId": server.serverID}, nil)
	eventually(t, 10*time.Second, "the key is removed and recorded", func() bool {
		removals := server.state(t).KeyRemovals
		return len(removals) == 1 && removals[0].State == "SUCCEEDED"
	})
	arrange(t, "v1/work/deliver", map[string]string{"serverId": server.serverID}, nil)
	arrange(t, "v1/work/deliver", map[string]string{"serverId": server.serverID}, nil)
	state := server.state(t)
	if server.host.removed.Load() != 1 || state.KeyRemovals[0].Removed != 1 || state.RemovedActivities != 1 {
		t.Fatalf("removed %d times; %+v", server.host.removed.Load(), state)
	}
}

// lossy loses the answer to the first final result it sends: the control plane records it, and the Agent hears an
// error, as when the connection drops before the answer arrives.
type lossy struct {
	work.ControlPlane
	lost atomic.Bool
}

func (l *lossy) SendResult(ctx context.Context, result v1.Result) error {
	err := l.ControlPlane.SendResult(ctx, result)
	if err == nil && result.State == v1.ResultSucceeded && l.lost.CompareAndSwap(false, true) {
		return errors.New("the answer was lost")
	}
	return err
}

func TestContractALostResultIsSentAgainAndAcceptedOnce(t *testing.T) {
	server := enroll(t)
	var plane *lossy
	var once sync.Once
	server.run(t, func(inner work.ControlPlane) work.ControlPlane {
		once.Do(func() { plane = &lossy{ControlPlane: inner} })
		return plane
	})
	server.waitForSession(t)
	arrange(t, "v1/work/key-removal", map[string]string{"serverId": server.serverID}, nil)
	eventually(t, 15*time.Second, "the key removal is recorded", func() bool {
		removals := server.state(t).KeyRemovals
		return len(removals) == 1 && removals[0].State == "SUCCEEDED"
	})
	// The Agent sends the result again, which the control plane accepts without applying it a second time.
	time.Sleep(2 * time.Second)
	if !plane.lost.Load() {
		t.Fatal("no answer was lost")
	}
	if state := server.state(t); state.RemovedActivities != 1 || server.host.removed.Load() != 1 {
		t.Fatalf("removed %d times; %+v", server.host.removed.Load(), state)
	}
}

func TestContractAServerAwayGetsItsPendingWorkOnHello(t *testing.T) {
	server := enroll(t)
	// While no Agent runs, work waits: a key removal and a report someone asked for.
	arrange(t, "v1/work/key-removal", map[string]string{"serverId": server.serverID}, nil)
	arrange(t, "v1/work/check", map[string]string{"serverId": server.serverID}, nil)
	server.run(t, nil)
	eventually(t, 20*time.Second, "the pending work is done", func() bool {
		state := server.state(t)
		return len(state.KeyRemovals) == 1 && state.KeyRemovals[0].State == "SUCCEEDED" && state.ReportReceivedAt != nil
	})
	if server.host.removed.Load() != 1 {
		t.Fatalf("removed %d times", server.host.removed.Load())
	}
}

func TestContractWorkTheAgentCannotDoIsRefusedWithItsReason(t *testing.T) {
	server := enroll(t)
	journal := server.run(t, nil)
	server.waitForSession(t)
	// The Agent runs without the update's unit, so it cannot update itself.
	arrange(t, "v1/work/update", map[string]string{"serverId": server.serverID, "architecture": runtime.GOARCH}, nil)
	eventually(t, 10*time.Second, "the update ends with the reason", func() bool {
		updates := server.state(t).Updates
		return len(updates) == 1 && updates[0].Status == "FAILED"
	})
	state := server.state(t)
	want := `This Server's Agent cannot do this: it lacks the "update" capability. Update the Agent on this Server, then try again.`
	if state.Updates[0].LastError == nil || *state.Updates[0].LastError != want {
		t.Fatalf("last error %v", state.Updates[0].LastError)
	}
	entries, err := work.OpenJournal(journal)
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range entries.Entries() {
		if entry.Work.Kind == v1.KindUpdate {
			t.Fatal("the Agent was sent work it cannot do")
		}
	}
}
