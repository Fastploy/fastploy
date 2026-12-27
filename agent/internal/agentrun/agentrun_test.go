package agentrun

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"golang.zx2c4.com/wireguard/wgctrl/wgtypes"

	"github.com/fastploy/fastploy/agent/internal/bundle"
	"github.com/fastploy/fastploy/agent/internal/identity"
	"github.com/fastploy/fastploy/agent/internal/mesh"
	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	fpruntime "github.com/fastploy/fastploy/agent/internal/runtime"
	"github.com/fastploy/fastploy/agent/internal/securitywork"
	"github.com/fastploy/fastploy/agent/internal/update"
)

func TestTheHelloIsProtocolOnesWithTheCapabilitiesOfTheWorkThisAgentRuns(t *testing.T) {
	id, err := identity.Generate()
	if err != nil {
		t.Fatal(err)
	}
	const serverID = "4b7c2a10-8d3e-4f6a-9b21-5c0d7e8f9a12"
	bundleVersion := "0.62.0"
	encoded, err := Hello(context.Background(), *fakeFacts(t), id, serverID, "0.62.0", "0000000", &bundleVersion,
		Capabilities(true, false, false, false), []v1.Kind{v1.KindMeshConfig})
	if err != nil {
		t.Fatal(err)
	}
	var hello v1.Hello
	if err := v1.Decode(encoded, &hello); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(hello.LostDocuments, []v1.Kind{v1.KindMeshConfig}) {
		t.Errorf("lost documents %v", hello.LostDocuments)
	}
	if hello.Protocol != v1.Protocol || hello.MinProtocol != v1.MinProtocol || hello.Agent.Version != "0.62.0" ||
		hello.Server != (v1.ServerKeys{ID: serverID, IdentityKey: id.IdentityKey(), SealingKey: id.SealingKey()}) ||
		hello.Facts.Hostname != "contract-vm" || *hello.Agent.Bundle != "0.62.0" || len(encoded) > 16<<10 {
		t.Fatalf("hello %s", encoded)
	}
	want := []v1.Capability{v1.CapabilityBundle, v1.CapabilityCleanup, v1.CapabilityKernelChoice, v1.CapabilityMesh,
		v1.CapabilityMeshProbe, v1.CapabilityReboot, v1.CapabilitySecurityBlocking,
		v1.CapabilitySecurityCountryRanges, v1.CapabilitySecurityKeyRemoval, v1.CapabilitySecurityReport,
		v1.CapabilityUpdate, v1.CapabilityVolumeImages}
	if !slices.Equal(hello.Capabilities, want) {
		t.Fatalf("capabilities %v", hello.Capabilities)
	}
	// Only a Server whose firewall holds the hub's forwarding can be made a hub.
	if slices.Contains(want, v1.CapabilityMeshHub) {
		t.Fatal("names mesh.hub without the hub's forwarding")
	}
	hub := Capabilities(true, true, false, false)
	if !slices.Contains(hub, v1.CapabilityMeshHub) || !slices.IsSorted(hub) || len(hub) != len(want)+1 {
		t.Fatalf("a hub's capabilities %v", hub)
	}
	// The proxy document, its stopped routes and its upgrade only once install step 10 put fastploy-proxy's unit in
	// place.
	if slices.Contains(want, v1.CapabilityProxy) || slices.Contains(want, v1.CapabilityProxyStopped) ||
		slices.Contains(want, v1.CapabilityProxyUpgrade) {
		t.Fatal("names proxy without fastploy-proxy's unit")
	}
	entrance := Capabilities(true, false, true, false)
	if !slices.Contains(entrance, v1.CapabilityProxy) || !slices.Contains(entrance, v1.CapabilityProxyStopped) ||
		!slices.Contains(entrance, v1.CapabilityProxyUpgrade) || !slices.IsSorted(entrance) ||
		len(entrance) != len(want)+3 {
		t.Fatalf("an entrance's capabilities %v", entrance)
	}
	// The runtime's documents only once install step 8 put Fastploy's containerd in place.
	if slices.Contains(want, v1.CapabilityWorkloads) || slices.Contains(want, v1.CapabilityNet) ||
		slices.Contains(want, v1.CapabilityStorageCredentials) || slices.Contains(want, v1.CapabilityTasks) ||
		slices.Contains(want, v1.CapabilityTasksSidecarVolumes) ||
		slices.Contains(want, v1.CapabilityTasksSidecars) || slices.Contains(want, v1.CapabilityBuilds) ||
		slices.Contains(want, v1.CapabilityRegistry) || slices.Contains(want, v1.CapabilityVolumeSnapshots) ||
		slices.Contains(want, v1.CapabilityRuntimeCheck) {
		t.Fatal("names workloads, net, storage credentials, tasks, builds, registry, volume snapshots or the " +
			"runtime check without Fastploy's containerd")
	}
	runs := Capabilities(true, false, false, true)
	if !slices.Contains(runs, v1.CapabilityWorkloads) || !slices.Contains(runs, v1.CapabilityNet) ||
		!slices.Contains(runs, v1.CapabilityStorageCredentials) || !slices.Contains(runs, v1.CapabilityTasks) ||
		!slices.Contains(runs, v1.CapabilityTasksSidecarVolumes) ||
		!slices.Contains(runs, v1.CapabilityTasksSidecars) || !slices.Contains(runs, v1.CapabilityBuilds) ||
		!slices.Contains(runs, v1.CapabilityBuildsScoped) ||
		!slices.Contains(runs, v1.CapabilityRegistry) || !slices.Contains(runs, v1.CapabilityVolumeSnapshots) ||
		!slices.Contains(runs, v1.CapabilityVolumeCloneReplaces) || !slices.Contains(runs, v1.CapabilityVolumeCopy) ||
		!slices.Contains(runs, v1.CapabilityVolumeCopyAppVolume) || !slices.Contains(runs, v1.CapabilityVolumeGrowth) ||
		!slices.Contains(runs, v1.CapabilityRuntimeCheck) || !slices.IsSorted(runs) || len(runs) != len(want)+16 {
		t.Fatalf("a runtime Server's capabilities %v", runs)
	}
}

func TestAgent80SendsTheRuntimeStreamsToTheRuntimeTheRegistryToItAndTheRestToTheWork(t *testing.T) {
	work := http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		_, _ = fmt.Fprintf(response, "work %s", request.URL.Path)
	})
	streams := http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		_, _ = fmt.Fprintf(response, "runtime %s", request.URL.Path)
	})
	ingress := http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		_, _ = fmt.Fprintf(response, "proxy %s", request.URL.Path)
	})
	computeRegistry := http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		_, _ = fmt.Fprintf(response, "registry %s", request.URL.Path)
	})
	handler := Handler(work, streams, ingress, computeRegistry)
	for target, want := range map[string]string{
		"/v1/system/registry/v2/":        "200 registry /v1/system/registry/v2/",
		"/v1/work":                       "200 work /v1/work",
		"/v1/wake":                       "200 work /v1/wake",
		"/v1/proxy/stats":                "200 proxy /v1/proxy/stats",
		fpruntime.Prefix + "/containers": "200 runtime " + fpruntime.Prefix + "/containers",
	} {
		recorder := httptest.NewRecorder()
		handler.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "http://agent"+target, nil))
		if got := fmt.Sprintf("%d %s", recorder.Code, recorder.Body.String()); got != want {
			t.Errorf("%s answered %q, want %q", target, got, want)
		}
	}
}

func TestRunNeedsAnEnrolledServer(t *testing.T) {
	directory := filepath.Join(t.TempDir(), "identity")
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	err := Run(ctx, Config{IdentityDirectory: directory, JournalDirectory: t.TempDir()})
	if err == nil || !strings.Contains(err.Error(), "the Server's identity") {
		t.Fatalf("without keys: %v", err)
	}
	if _, _, err := identity.LoadOrCreate(directory); err != nil {
		t.Fatal(err)
	}
	err = Run(ctx, Config{IdentityDirectory: directory, JournalDirectory: t.TempDir()})
	if err == nil || !strings.Contains(err.Error(), "the Server's enrollment") {
		t.Fatalf("without enrollment: %v", err)
	}
	if err := identity.SaveServer(directory, identity.Server{ServerID: "4b7c2a10-8d3e-4f6a-9b21-5c0d7e8f9a12",
		AgentsURL: "http://203.0.113.1"}); err != nil {
		t.Fatal(err)
	}
	if err := Run(ctx, Config{IdentityDirectory: directory, JournalDirectory: t.TempDir()}); err == nil {
		t.Fatal("ran against an agents URL that is not https://")
	}
}

func TestAFencedRefusalFencesTheFirewallAndNoOtherDoes(t *testing.T) {
	fenced := 0
	onRefusal := fenceOnRefusal(context.Background(), func(context.Context) error {
		fenced++
		return nil
	})
	onRefusal(v1.Refusal{Refused: v1.RefusedRevoked})
	onRefusal(v1.Refusal{Refused: v1.RefusedProtocol})
	if fenced != 0 {
		t.Fatalf("fenced on a refusal that is not fenced")
	}
	onRefusal(v1.Refusal{Refused: v1.RefusedFenced})
	onRefusal(v1.Refusal{Refused: v1.RefusedFenced})
	if fenced != 2 {
		t.Fatalf("fenced %d times for two fenced refusals", fenced)
	}
	// A failure is logged and asked again with the next refusal, ten minutes later.
	fenceOnRefusal(context.Background(), func(context.Context) error { return errors.New("no systemd-run") })(
		v1.Refusal{Refused: v1.RefusedFenced})
}

// Until install wrote the update's unit, the Agent does not name the update or the restart, so it is never sent one
// whose end no Agent started by systemd would report.
func TestTheUpdateAndTheRestartAreNamedOnlyOnceTheUpdatesUnitIsInstalled(t *testing.T) {
	without, with := Capabilities(false, false, false, false), Capabilities(true, false, false, false)
	for _, capability := range []v1.Capability{v1.CapabilityUpdate, v1.CapabilityReboot} {
		if slices.Contains(without, capability) || !slices.Contains(with, capability) {
			t.Fatal(capability, without, with)
		}
	}
	if fileExists(filepath.Join(t.TempDir(), "fastploy-agent-update@.service")) {
		t.Fatal("a missing unit exists")
	}
}

// failingOnce fails its first n confirmations, then confirms, or refuses with refusal.
type failingOnce struct {
	failures int
	refusal  error
	calls    int
}

func (f *failingOnce) Confirm(update.Pending, string, update.Finish) error {
	f.calls++
	if f.refusal != nil {
		return f.refusal
	}
	if f.calls <= f.failures {
		return errors.New("the journal could not be written")
	}
	return nil
}

// A confirmation that failed is tried again, not swallowed; one the rollback refused is not.
func TestAFailedConfirmationIsTriedAgain(t *testing.T) {
	confirmer := &failingOnce{failures: 2}
	c := &confirmation{updater: confirmer, pending: &update.Pending{WorkID: "w", Version: "0.63.0"}, every: time.Millisecond}
	c.until(context.Background(), "the session")
	if confirmer.calls != 3 || !c.confirm("HTTPS") || confirmer.calls != 3 {
		t.Fatalf("%d calls", confirmer.calls)
	}

	refused := &failingOnce{refusal: update.ErrRolledBack}
	c = &confirmation{updater: refused, pending: &update.Pending{WorkID: "w", Version: "0.63.0"}, every: time.Millisecond}
	c.until(context.Background(), "the session")
	if !c.confirm("HTTPS") || refused.calls != 1 {
		t.Fatalf("%d calls", refused.calls)
	}
	if !(&confirmation{}).confirm("the session") {
		t.Fatal("nothing pending is not settled")
	}
}

// testMesh is wg0 in a temporary directory, on a host with no WireGuard device yet: the mesh's own tests bring wg0 up
// in network namespaces.
func testMesh(t *testing.T) *mesh.Mesh {
	return &mesh.Mesh{Paths: mesh.PathsIn(filepath.Join(t.TempDir(), "mesh")), System: mesh.System{
		WireGuard: noWireGuard{}, Link: noLink{}, Now: time.Now,
		Ping: func(context.Context, netip.Addr, time.Duration) (time.Duration, error) {
			return 0, errors.New("no wg0")
		}}}
}

type noWireGuard struct{}

func (noWireGuard) Device(string) (*wgtypes.Device, error) { return nil, os.ErrNotExist }
func (noWireGuard) ConfigureDevice(string, wgtypes.Config) error {
	return errors.New("no WireGuard on this host")
}

type noLink struct{}

func (noLink) Ensure(context.Context, string, netip.Prefix, int) error {
	return errors.New("no wg0 on this host")
}
func (noLink) Remove(context.Context, string) error                 { return nil }
func (noLink) Routes(context.Context, string, []netip.Prefix) error { return nil }

func noProbes(ctx context.Context, _ func(v1.ProbeReceipt)) error {
	<-ctx.Done()
	return nil
}

// reportPlane counts the security reports it takes.
type reportPlane struct{ reports chan struct{} }

func (p reportPlane) SendSecurityReport(context.Context, []byte) error {
	p.reports <- struct{}{}
	return nil
}

func (reportPlane) CountryRanges(context.Context, string) (v1.CountryRanges, error) {
	return v1.CountryRanges{}, errors.ErrUnsupported
}

// A firewall that broke, or works again, is reported at once rather than hours later, however often it asks.
func TestASecurityReportIsSentAtTheWelcomeAndWhenAskedFor(t *testing.T) {
	report, err := os.ReadFile("../securitywork/testdata/collected-report.json")
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), time.Minute)
	defer cancel()
	plane := reportPlane{reports: make(chan struct{})}
	security := &securitywork.Executors{ControlPlane: plane, Host: securitywork.Host{
		CollectReport: func(context.Context) ([]byte, error) { return report, nil }}}
	welcomed, soon := make(chan struct{}), make(chan struct{}, 1)
	go sendReports(ctx, welcomed, soon, security)
	close(welcomed)
	next := func(what string) {
		t.Helper()
		select {
		case <-plane.reports:
		case <-ctx.Done():
			t.Fatalf("no report %s", what)
		}
	}
	next("at the welcome")
	kick(soon)
	kick(soon)
	next("when the firewall asked")
}

// The installer trusts the session file: one left by a session that ended, or by an earlier run, must not stand
// for an open session.
func TestTheSessionFileIsOnlyThereWhileASessionIsOpen(t *testing.T) {
	directory := filepath.Join(t.TempDir(), "identity")
	if _, _, err := identity.LoadOrCreate(directory); err != nil {
		t.Fatal(err)
	}
	// Nothing listens here: every session attempt ends at once.
	if err := identity.SaveServer(directory, identity.Server{ServerID: "4b7c2a10-8d3e-4f6a-9b21-5c0d7e8f9a12",
		AgentsURL: "http://127.0.0.1:1"}); err != nil {
		t.Fatal(err)
	}
	sessionFile := filepath.Join(t.TempDir(), "session")
	if err := os.WriteFile(sessionFile, []byte("an old session\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	// The Agent's own update and bundle stay in the test's directories, and nothing runs systemctl.
	paths := update.Paths{Binary: filepath.Join(t.TempDir(), "fastploy-agent"), Directory: t.TempDir()}
	store := bundle.Store{Directory: t.TempDir()}
	go func() {
		done <- Run(ctx, Config{IdentityDirectory: directory, JournalDirectory: t.TempDir(), Facts: fakeFacts(t),
			SessionFile: sessionFile, Update: &paths, Bundle: &store, UpdateUnit: filepath.Join(t.TempDir(), "unit"),
			Mesh: testMesh(t), ReadProbes: noProbes,
			Systemctl: func(context.Context, ...string) error { return errors.New("no systemd in the test") }})
	}()
	// Only ends a test whose file never goes: the test waits for the condition, never for a time.
	deadline := time.After(time.Minute)
	tick := time.NewTicker(20 * time.Millisecond)
	defer tick.Stop()
	for {
		if _, err := os.Stat(sessionFile); errors.Is(err, os.ErrNotExist) {
			break
		}
		select {
		case <-deadline:
			cancel()
			t.Fatal("the stale session file is still there without a session")
		case <-tick.C:
		}
	}
	cancel()
	<-done
}

func TestASessionsEndRemovesItsFile(t *testing.T) {
	sessionFile := filepath.Join(t.TempDir(), "session")
	file := sessionRecord(sessionFile)
	file.welcomed("4f5d6c7b-0000-4000-8000-000000000001")
	if content, err := os.ReadFile(sessionFile); err != nil || string(content) != "4f5d6c7b-0000-4000-8000-000000000001\n" {
		t.Fatalf("session file %q: %v", content, err)
	}
	file.ended()
	if _, err := os.Stat(sessionFile); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("the session file outlived its session: %v", err)
	}
	file.ended()
	sessionRecord("").welcomed("ignored")
}
