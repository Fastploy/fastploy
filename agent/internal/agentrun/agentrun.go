// Package agentrun is `fastploy-agent run`: the enrolled Server's session with the control plane, the work
// it receives through it, and its security reports. Install writes the identity it reads, and waits for the session
// file it writes at each welcome.
package agentrun

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"maps"
	"net/http"
	"net/netip"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/fastploy/fastploy/agent/internal/bundle"
	"github.com/fastploy/fastploy/agent/internal/facts"
	"github.com/fastploy/fastploy/agent/internal/firewall"
	"github.com/fastploy/fastploy/agent/internal/hostpolicy"
	"github.com/fastploy/fastploy/agent/internal/identity"
	"github.com/fastploy/fastploy/agent/internal/install"
	"github.com/fastploy/fastploy/agent/internal/mesh"
	"github.com/fastploy/fastploy/agent/internal/netstack"
	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	"github.com/fastploy/fastploy/agent/internal/proxy"
	"github.com/fastploy/fastploy/agent/internal/reboot"
	"github.com/fastploy/fastploy/agent/internal/registry"
	"github.com/fastploy/fastploy/agent/internal/release"
	fpruntime "github.com/fastploy/fastploy/agent/internal/runtime"
	"github.com/fastploy/fastploy/agent/internal/securitywork"
	"github.com/fastploy/fastploy/agent/internal/session"
	"github.com/fastploy/fastploy/agent/internal/update"
	"github.com/fastploy/fastploy/agent/internal/volumes"
	"github.com/fastploy/fastploy/agent/internal/work"
)

const (
	// reportEvery is how often the Agent sends a security report unasked.
	reportEvery = 6 * time.Hour
	// confirmAfter is how long an updated Agent waits for its session's welcome before it confirms over HTTPS
	// instead, well inside the supervisor's 90 seconds; confirmEvery spaces its tries.
	confirmAfter = 20 * time.Second
	confirmEvery = 10 * time.Second
	// settleEvery is how often the running Agent fails an update whose supervisor never swapped it.
	settleEvery   = time.Minute
	installedPath = "/v1/installed"
	// dockerEvery is how often the Agent checks its accepts in Docker's firewall, which Docker rewrites when it
	// restarts.
	dockerEvery = 10 * time.Second
	// firewallEvery is how often the Agent checks that its firewall's rules are live.
	firewallEvery = 10 * time.Second
	// networkEvery is how often the resolver and the private addresses' table check the Server's container subnet.
	networkEvery = 10 * time.Second
	// capabilitiesEvery is how often the Agent checks whether an install step added a capability its hello lacks.
	capabilitiesEvery = 5 * time.Second
	// storageEvery is how often the Agent sends a storage report besides the one after each volume operation.
	storageEvery = 5 * time.Minute
)

const (
	meshReportPath    = "/v1/reports/mesh"
	runtimeReportPath = "/v1/reports/runtime"
	storageReportPath = "/v1/reports/storage"
)

// Config is what `run` needs. The hosts default to the running system's; tests replace them.
type Config struct {
	IdentityDirectory string
	JournalDirectory  string
	// EventsDirectory holds the runtime's event journal; "events" beside JournalDirectory when empty
	// (/var/lib/fastploy/agent/events).
	EventsDirectory string
	// SignedHost binds signed requests to agents.<platform domain> when the agents URL is a development address.
	SignedHost string
	Version    string
	Commit     string
	Security   *securitywork.Host
	Facts      *facts.Host
	// ControlPlane wraps the results' control plane; tests use it to lose an answer.
	ControlPlane func(work.ControlPlane) work.ControlPlane
	// Update and Bundle are where the Agent's binary, its update and the Server bundle live; the system's when nil.
	Update *update.Paths
	Bundle *bundle.Store
	// ReleaseKeys are the keys releases are checked with; the ones this build trusts when nil.
	ReleaseKeys release.Keys
	// Systemctl runs systemctl; the system's when nil.
	Systemctl func(ctx context.Context, args ...string) error
	// UpdateUnit is fastploy-agent-update@.service, which install writes: the Agent names its update capability only
	// once it is there. update.UnitPath when empty.
	UpdateUnit string
	// ConfirmAfter is how long an updated Agent waits for a welcome before it confirms over HTTPS; 20 seconds when
	// zero.
	ConfirmAfter time.Duration
	// Fence switches the firewall to its fenced profile; firewall.FenceOutsideSandbox by default.
	Fence func(context.Context) error
	// Mesh is wg0; the running Server's when nil.
	Mesh *mesh.Mesh
	// ReadProbes reads the outside probe's nonces from NFLOG group 5182; mesh.ReadProbes in the Agent's own network
	// namespace when nil.
	ReadProbes func(ctx context.Context, deliver func(v1.ProbeReceipt)) error
	// Runtime is where the Replicas' containers run; Fastploy's containerd when nil. Workloads and Logs are where the
	// workloads document and the containers' logs are kept; the system's when nil.
	// Artifacts and Secrets are where the sealed bundles are kept and opened into tmpfs; the system's when nil.
	Runtime   fpruntime.Runtime
	Workloads *fpruntime.Store
	Logs      *fpruntime.Logs
	Artifacts *fpruntime.Artifacts
	Secrets   *fpruntime.Secrets
	// Builds is where builds keep their workspaces; fpruntime.SystemBuildsDirectory when empty.
	Builds string
	// Proxy is where fastploy-proxy and its document live; the system's when nil.
	Proxy *proxy.Paths
	// Credentials is where the storage credentials document is kept; the system's when nil.
	Credentials *fpruntime.Credentials
	// WALSpool is where the PostgreSQL WAL streams keep their spools; fpruntime.SystemWALSpool when empty.
	WALSpool string
	// Cleanup runs the cleanup work; install.SystemCleanup().Executor() by default.
	Cleanup work.Executor
	// SessionFile, when set, records the session's ID each time the control plane welcomes it, which the
	// installer waits for.
	SessionFile string
}

// Run holds the session and runs the work it brings until ctx ends.
func Run(ctx context.Context, config Config) error {
	id, err := identity.Load(config.IdentityDirectory)
	if err != nil {
		return fmt.Errorf("the Server's identity: %w", err)
	}
	server, err := identity.LoadServer(config.IdentityDirectory)
	if err != nil {
		return fmt.Errorf("the Server's enrollment: %w", err)
	}
	client, err := identity.NewClient(server.AgentsURL, config.SignedHost)
	if err != nil {
		return err
	}
	journal, err := work.OpenJournal(config.JournalDirectory)
	if err != nil {
		return fmt.Errorf("the work journal: %w", err)
	}
	security := &securitywork.Executors{
		Host:         valueOr(config.Security, securitywork.SystemHost),
		ControlPlane: securitywork.Client{Client: client, Identity: id, ServerID: server.ServerID},
	}
	var plane work.ControlPlane = work.ControlPlaneClient{Client: client, Identity: id, ServerID: server.ServerID}
	if config.ControlPlane != nil {
		plane = config.ControlPlane(plane)
	}
	// Once the Server's cleanup starts, nothing here changes the Server any more.
	retired := openRetirement(ctx, filepath.Join(filepath.Dir(config.JournalDirectory), "retired"))
	factsHost := valueOr(config.Facts, facts.SystemHost)
	store := valueOr(config.Bundle, bundle.SystemStore)
	download := func(ctx context.Context, target string, limit int64) ([]byte, error) {
		return client.SignedDownload(ctx, id, server.ServerID, target, limit)
	}
	keys := config.ReleaseKeys
	if keys == nil {
		keys = release.Trusted()
	}
	run := config.Systemctl
	if run == nil {
		run = systemctl
	}
	updater := &update.Updater{Paths: valueOr(config.Update, update.SystemPaths), Keys: keys, Version: config.Version,
		Architecture: runtime.GOARCH, Download: download, Systemctl: run, Now: time.Now, Pause: time.Second}
	applier := &bundle.Applier{Store: store, Keys: keys, Fetch: download, Now: time.Now,
		ClockSynchronized: factsHost.ClockSynchronized, Architecture: runtime.GOARCH}
	wg0 := config.Mesh
	if wg0 == nil {
		// The container subnet and a hub's forwarding go to the firewall's table, outside the sandbox.
		system, closeMesh, err := mesh.Open(true)
		if err != nil {
			return fmt.Errorf("wg0: %w", err)
		}
		defer func() { _ = closeMesh() }()
		wg0 = system
	}
	meshService := mesh.NewService(wg0, func(ctx context.Context, report []byte) error {
		_, err := client.SignedPost(ctx, id, server.ServerID, meshReportPath, report)
		return err
	})
	executors := security.Map()
	executors[v1.KindMeshConfig] = meshService.Execute
	executors[v1.KindMeshProbe] = meshService.Expect
	executors[v1.KindUpdate] = updater.Execute
	// A System update's restart, which the Agent that starts after the boot reports.
	rebooter := &reboot.Rebooter{Host: reboot.SystemHost(run)}
	executors[v1.KindReboot] = rebooter.Execute
	executors[v1.KindBundleApply] = applier.Execute
	images := volumes.SystemImages(func(ctx context.Context, body []byte) error {
		_, err := client.SignedPost(ctx, id, server.ServerID, storageReportPath, body)
		return err
	})
	maps.Copy(executors, images.Executors())
	// A Replica whose volumes cannot be staged yet starts as soon as their filesystem is mounted.
	retired.start(images.Watch)
	retired.start(volumes.SystemKeeper().Run)
	// Volume moves between Servers: each copy hands its item over and finishes it when it ended.
	copies := volumes.SystemCopies(images, id.Open)
	executors[v1.KindVolumesCopy] = copies.Execute
	events, err := fpruntime.OpenJournal(eventsDirectory(config), time.Now)
	if err != nil {
		return fmt.Errorf("the event journal: %w", err)
	}
	defer func() { _ = events.Close() }()
	artifacts := valueOr(config.Artifacts, fpruntime.SystemArtifacts)
	artifacts.Fetch = func(ctx context.Context, artifact string) ([]byte, error) {
		return client.SignedDownload(ctx, id, server.ServerID, "/v1/artifacts/"+artifact, fpruntime.MaxSealedBytes)
	}
	artifacts.Open = id.Open
	initBinary := filepath.Join(fpruntime.SystemInstallPaths().Binaries, fpruntime.InitBinary)
	reconciler := &fpruntime.Reconciler{Runtime: config.Runtime, Store: valueOr(config.Workloads, fpruntime.SystemStore),
		Logs: valueOr(config.Logs, fpruntime.SystemLogs), Artifacts: &artifacts,
		Secrets: valueOr(config.Secrets, fpruntime.SystemSecrets), Init: initBinary, Volumes: images,
		Known: events.Known}
	tasks := &fpruntime.Tasks{Reconciler: reconciler}
	reconciler.KeepSealed = tasks.Sealed
	builds := &fpruntime.Builds{Reconciler: reconciler, Directory: config.Builds, Open: id.Open}
	if builds.Directory == "" {
		builds.Directory = fpruntime.SystemBuildsDirectory
	}
	recorder := &fpruntime.Recorder{Journal: events, Observe: reconciler.Status, Synced: reconciler.Synced}
	reconciler.OnChange = recorder.Changed
	// revised asks for a heartbeat once another document was applied.
	revised := make(chan struct{}, 1)
	reconciler.OnRevision = func() { kick(revised) }
	// The lease and its mesh failsafe: renewed by the heartbeats' answers, vouched for over wg0.
	lease := &fpruntime.Lease{Self: server.ServerID, Clock: fpruntime.BootClock, Boot: fpruntime.BootID(),
		Directory: filepath.Join(filepath.Dir(config.JournalDirectory), "lease"), Owned: reconciler.Ownership,
		Generation: reconciler.Generation, OnChange: reconciler.Kick}
	// A fenced Continuous PostgreSQL, and a volume restored on another Server while this one was away, stay stopped.
	reconciler.Fences = lease
	// Cron jobs fire from the document on disk, under the lease.
	cron := &fpruntime.Cron{Tasks: tasks, Lease: lease, Jobs: reconciler.CronJobs, Boot: fpruntime.BootClock,
		Directory: filepath.Join(filepath.Dir(config.JournalDirectory), "cron")}
	tasks.Admit = cron.Admit
	reconciler.Released = cron.Released
	reporter := &fpruntime.Reporter{Journal: events, Recorder: recorder, Lease: lease, Runs: cron, Revised: revised,
		Post: func(ctx context.Context, body []byte) ([]byte, error) {
			return client.SignedPost(ctx, id, server.ServerID, runtimeReportPath, body)
		}}
	credentials := config.Credentials
	if credentials == nil {
		system := fpruntime.SystemCredentials()
		credentials = &system
	}
	credentials.Open = id.Open
	executors[v1.KindStorageCredentials] = credentials.Execute
	reconciler.WAL = &fpruntime.WALStreams{Spool: config.WALSpool, Credentials: credentials}
	if reconciler.WAL.Spool == "" {
		reconciler.WAL.Spool = fpruntime.SystemWALSpool
	}
	// The Compute's registry, on the Server the storage credentials document names.
	var computeRegistry *registry.Registry
	// reportSoon asks for a security report before the next one is due.
	reportSoon := make(chan struct{}, 1)
	// What resolves an image's digest for a control plane that cannot reach its registry: this Server's containerd.
	var imageResolver fpruntime.ImageResolver
	stats := fpruntime.SystemStatsPaths()
	// The documents on disk a hello names when they are lost: here those only a whole Server keeps.
	kept := &documents{}
	// The runtime the check asks, taken before the reconciler's goroutines wrap it.
	checked := reconciler.Runtime
	if reconciler.Runtime == nil {
		system := fpruntime.SystemContainerd(updater.Paths.Binary)
		checked = system
		stack := netstack.System()
		// Each container's network counters are its veth's.
		stats.Link = netstack.HostName
		system.Network = stack
		defer func() { _ = system.Close() }()
		reconciler.Runtime = system
		imageResolver = system
		// A database's extensions, mounted from their images' views.
		reconciler.Views = system
		retired.start(fpruntime.Housekeeping{Store: system, Logs: reconciler.Logs, Desired: reconciler.Desired,
			Root: volumes.System().RootSpace, Now: time.Now}.Run)
		retired.start((&volumes.Growth{Images: images, Limits: reconciler.VolumeLimits, Now: time.Now}).Run)
		retired.start(func(ctx context.Context) {
			if err := install.KeepUnits(ctx, hostpolicy.SystemHost()); err != nil {
				slog.Warn("the units of the next boot are not this Agent's", "error", err)
			}
		})
		keeper := &firewall.Keeper{Host: hostpolicy.SystemHost(), Report: func() { kick(reportSoon) }}
		retired.start(func(ctx context.Context) { keeper.Run(ctx, firewallEvery) })
		// Docker's firewall, where the Server runs Docker, lets the containers' traffic through.
		retired.start(func(ctx context.Context) { netstack.Docker{Run: hostpolicy.SystemHost().Run}.Keep(ctx, dockerEvery) })
		// The private addresses and the containers' resolver, from the network document on disk at first.
		private := netstack.SystemPrivate(stack)
		stack.Named = private.Named
		system.Admit = private.Admit
		reconciler.Admitted = private.Admitted
		system.Registry = private.Registry
		computeRegistry = registry.SystemRegistry(system, credentials)
		executors[v1.KindRegistryGC] = computeRegistry.Collect
		executors[v1.KindNetConfig] = private.Execute
		kept.all = append(kept.all,
			document{v1.KindNetConfig, private.Path(), damaged(private.Kept)},
			document{v1.KindSecurityDesired, firewall.StatePath,
				func() bool { return firewall.Lost(hostpolicy.SystemHost()) }})
		lease.Net = private.Takeover
		// The lease judges the takeover set from the start: an unreadable document leaves it unknown, which fences.
		if err := private.LoadKept(ctx); err != nil {
			slog.Error("the network document on disk cannot be read; fenceable workloads wait for the next one",
				"error", err)
		}
		retired.start(func(ctx context.Context) {
			if err := private.Run(ctx, networkEvery); err != nil {
				slog.Error("the private addresses", "error", err)
			}
		})
		resolver := &netstack.Resolver{Lookup: private.Lookup, Environment: environmentOf(reconciler, tasks),
			Subnet: stack.Subnet, Upstreams: netstack.SystemUpstreams, Wait: 2 * time.Second}
		retired.start(func(ctx context.Context) { resolver.Run(ctx, networkEvery) })
	}
	executors[v1.KindWorkloadsDesired] = reconciler.Execute
	// The runtime check: asked for after a System update restart, and run by a Server bundle that
	// changed the runtime, which goes back to the bundle before when it fails.
	check := fpruntime.RuntimeCheck{Runtime: checked, Init: initBinary}
	executors[v1.KindRuntimeCheck] = check.Execute
	var last said
	applier.Installed = upgradeRuntime(func(ctx context.Context, directory string) (bool, error) {
		return fpruntime.Upgrade(ctx, hostpolicy.SystemHost(), fpruntime.SystemInstallPaths(), directory)
	}, check.Run, last.runtimeUpgraded)
	ingress := &proxy.Proxy{Paths: valueOr(config.Proxy, proxy.SystemPaths), Host: hostpolicy.SystemHost(),
		Bundle: store.Current, Open: id.Open,
		Program: func(name string) ([]byte, error) { return store.Program(name, runtime.GOARCH) }}
	kept.all = append(kept.all,
		document{v1.KindMeshConfig, wg0.Paths.State,
			damaged(func() (*mesh.State, error) { return mesh.LoadState(wg0.Paths) })},
		document{v1.KindWorkloadsDesired, reconciler.Store.Path(), damaged(reconciler.Store.Load)},
		document{v1.KindStorageCredentials, credentials.Path(), damaged(credentials.Load)},
		document{v1.KindProxyConfig, ingress.Paths.Desired,
			damaged(func() (*proxy.Desired, error) { return proxy.LoadDesired(ingress.Paths.Desired) })})
	executors[v1.KindProxyConfig] = ingress.Execute
	executors[v1.KindProxyUpgrade] = ingress.Upgrade
	executors[v1.KindCleanup] = config.Cleanup
	// The lease and Cron judge what this Server holds before either runs (Reconciler.Run loads it again, unchanged).
	if err := reconciler.Load(); err != nil {
		slog.Error("the workloads document on disk cannot be read; containers are left as they are until the next one",
			"error", err)
	}
	if err := lease.Load(); err != nil {
		return fmt.Errorf("the lease: %w", err)
	}
	if err := cron.Load(); err != nil {
		return fmt.Errorf("the Cron jobs' state: %w", err)
	}
	if config.Cleanup == nil {
		executors[v1.KindCleanup] = install.SystemCleanup().Executor()
	}
	executors[v1.KindTaskRun] = tasks.Run
	executors[v1.KindTaskCancel] = tasks.Cancel
	executors[v1.KindBuildRun] = builds.Run
	executors[v1.KindBuildCancel] = builds.Cancel
	retired.gate(executors)
	// A task's container outlives the Agent, so a task that was running is adopted (Tasks.Resume), not failed.
	held := func(entry work.Entry) bool { return entry.Work.Kind == v1.KindTaskRun || updater.Held(entry) }
	runner := work.NewRunner(work.Config{Journal: journal, Executors: executors, ControlPlane: plane, Held: held,
		Restarted: rebooter.Restarted})
	rebooter.Restarting, rebooter.Acknowledged = runner.Restarting, runner.Acknowledged
	tasks.Items = runner
	copies.Finish = runner.Finish
	if computeRegistry != nil {
		computeRegistry.Finish = runner.Finish
	}
	builds.Finish, builds.Progress = runner.Finish, runner.Progress
	// An update a previous Agent left is settled first: rolled back, failed, or waiting for this Agent to confirm.
	pending, err := updater.Resume(ctx, runner.Finish)
	if err != nil {
		return fmt.Errorf("the Agent update under way: %w", err)
	}
	confirm := &confirmation{updater: updater, pending: pending, finish: runner.Finish, every: confirmEvery}
	unit := config.UpdateUnit
	if unit == "" {
		unit = update.UnitPath
	}
	fence := config.Fence
	if fence == nil {
		fence = firewall.FenceOutsideSandbox
	}
	capabilities := func() []v1.Capability {
		// Each hello names update and reboot once install wrote the update's unit.
		return Capabilities(fileExists(unit), wg0.System.SetNetwork != nil, ingress.Installed(),
			fileExists(fpruntime.SystemInstallPaths().Unit))
	}
	// A retired Server's documents are being removed: none of them is lost.
	lost := func() []v1.Kind {
		if retired.retired.Load() {
			return []v1.Kind{}
		}
		return kept.lost()
	}
	hello := func() ([]byte, error) {
		can, missing := capabilities(), lost()
		last.say(can, missing)
		return Hello(ctx, factsHost, id, server.ServerID, config.Version, config.Commit, installedBundle(store), can,
			missing)
	}
	// An install step that adds a capability, such as the runtime or the proxy, makes the session open again with it,
	// and so do a document the Server lost and an upgraded runtime.
	stale := func() bool { return last.stale(capabilities(), lost()) }
	var registryAdmin http.Handler = http.NotFoundHandler()
	if computeRegistry != nil {
		registryAdmin = computeRegistry.Proxy().Admin()
		retired.start(computeRegistry.Run)
	}
	handler := Handler(runner.Handler(), &fpruntime.Streams{Reconciler: reconciler, Tasks: tasks, Builds: builds,
		Volumes: images, Stats: stats, Images: imageResolver, Open: id.Open}, ingress.Streams(), registryAdmin)

	// A record left by an earlier run stands for no session of this one.
	record := sessionRecord(config.SessionFile)
	record.ended()
	ctx, stop := context.WithCancel(ctx)
	defer stop()
	// Every request after the first welcome: the API serves work, results and reports only to a Server whose session
	// agreed a protocol it serves.
	welcomed := make(chan struct{})
	var once sync.Once
	onWelcome := func(welcome v1.Welcome) {
		once.Do(func() { close(welcomed) })
		go confirm.until(ctx, "the session")
		record.welcomed(welcome.SessionID)
		// A control plane that was restored waits for a report from after its restore.
		images.Changed()
		runner.Wake()
	}
	if pending != nil {
		installed := func(ctx context.Context) error {
			body, err := v1.Encode(v1.Installed{Version: pending.Version})
			if err == nil {
				_, err = client.SignedPost(ctx, id, server.ServerID, installedPath, body)
			}
			return err
		}
		go confirmOverHTTPS(ctx, welcomed, installed, confirm, config.ConfirmAfter)
	}
	go settleStale(ctx, updater, runner.Finish)
	// Reports are taken only from a Server whose session agreed a protocol.
	go func() {
		select {
		case <-welcomed:
			images.Report(ctx, storageEvery)
		case <-ctx.Done():
		}
	}()
	done := make(chan error, 2)
	if !retired.retired.Load() {
		// The tasks a previous Agent left are adopted before any work runs.
		tasks.Resume(ctx, journal.Entries())
		cron.Resume(ctx)
		// A build does not outlive the Agent: what a previous one left goes, and its item fails as interrupted.
		builds.Resume(ctx)
	}
	retired.start(tasks.Keep)
	go func() { done <- runner.Run(ctx) }()
	// The containers run from the document on disk at once, with or without the control plane.
	retired.start(func(ctx context.Context) {
		if err := reconciler.Run(ctx); err != nil {
			slog.Error("the runtime stopped", "error", err)
		}
	})
	go func() {
		done <- session.Run(ctx, session.Config{Client: client, Identity: id, ServerID: server.ServerID, Hello: hello,
			Handler: handler, OnWelcome: onWelcome, OnRefusal: fenceOnRefusal(ctx, retired.unless(fence)), OnClosed: record.ended,
			Stale: stale, StaleEvery: capabilitiesEvery})
	}()
	go sendReports(ctx, welcomed, reportSoon, security)
	retired.start(func(ctx context.Context) { meshService.Run(ctx, welcomed) })
	go reporter.Run(ctx, welcomed)
	retired.start(lease.Run)
	retired.start(cron.Run)
	if lease.Net != nil {
		retired.start((&fpruntime.Prober{Lease: lease}).Run)
	}
	retired.start(ingress.Run)
	go readProbes(ctx, config.ReadProbes, meshService.Probe)
	err = <-done
	stop()
	<-done
	if errors.Is(err, context.Canceled) {
		return nil
	}
	return err
}

func eventsDirectory(config Config) string {
	if config.EventsDirectory != "" {
		return config.EventsDirectory
	}
	return filepath.Join(filepath.Dir(config.JournalDirectory), "events")
}

// upgradeRuntime puts a Server bundle's runtime programs in place on the running Server (upgrade), once install step 8
// installed Fastploy's containerd, and runs the runtime check when they changed: a runtime that fails it fails the
// bundle, which goes back to the one before. Programs that failed it are checked again when they are asked for again.
// Each check tells upgraded, as containerd may be another version now. Before step 8 it does nothing.
func upgradeRuntime(upgrade func(context.Context, string) (bool, error), check func(context.Context) error,
	upgraded func()) func(context.Context, string) error {
	unchecked := false
	return func(ctx context.Context, directory string) error {
		changed, err := upgrade(ctx, directory)
		if err != nil {
			return err
		}
		if !changed && !unchecked {
			return nil
		}
		err = check(ctx)
		unchecked = err != nil
		upgraded()
		return err
	}
}

// sessionRecord is the file the installer waits for: the open session's ID, there only while a session is open.
type sessionRecord string

// welcomed records the session the control plane just welcomed. A failure only delays the installer.
func (path sessionRecord) welcomed(sessionID string) {
	if path == "" {
		return
	}
	if err := os.WriteFile(string(path), []byte(sessionID+"\n"), 0o600); err != nil {
		slog.Warn("the session was not recorded for the installer", "error", err)
	}
}

// ended removes the record when a session closes or an attempt fails, so none stands for a session that is gone.
func (path sessionRecord) ended() {
	if path == "" {
		return
	}
	if err := os.Remove(string(path)); err != nil && !errors.Is(err, os.ErrNotExist) {
		slog.Warn("the ended session's record was not removed", "error", err)
	}
}

// fenceOnRefusal closes the Server's public ports when the control plane refuses its session as fenced:
// another Server took its place, so it must stop serving. The refusal comes again every ten minutes, and
// fencing again changes nothing.
func fenceOnRefusal(ctx context.Context, fence func(context.Context) error) func(v1.Refusal) {
	return func(refusal v1.Refusal) {
		if refusal.Refused != v1.RefusedFenced {
			return
		}
		if err := fence(ctx); err != nil {
			slog.Error("the firewall was not fenced", "error", err)
			return
		}
		slog.Warn("this Server was fenced: its firewall closed web traffic, the public database ports and the Apps' TCP and UDP ports")
	}
}

type confirmer interface {
	Confirm(pending update.Pending, how string, finish update.Finish) error
}

// confirmation confirms the update pending through the first way the control plane hears from this Agent. A
// confirmation that failed is tried again; one the rollback refused ends it.
type confirmation struct {
	updater confirmer
	pending *update.Pending
	finish  update.Finish
	every   time.Duration
	mu      sync.Mutex
	settled bool
}

// confirm tries once and says whether nothing is left to confirm.
func (c *confirmation) confirm(how string) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.pending == nil || c.settled {
		return true
	}
	err := c.updater.Confirm(*c.pending, how, c.finish)
	switch {
	case err == nil:
		slog.Info("the Agent update is confirmed", "version", c.pending.Version, "through", how)
	case errors.Is(err, update.ErrRolledBack):
		slog.Warn("the Agent update was rolled back before it was confirmed", "version", c.pending.Version)
	default:
		slog.Error("the Agent update was not confirmed", "version", c.pending.Version, "error", err)
		return false
	}
	c.settled = true
	return true
}

// until confirms through how, trying again every 10 seconds until it is settled or ctx ends.
func (c *confirmation) until(ctx context.Context, how string) {
	for !c.confirm(how) {
		select {
		case <-ctx.Done():
			return
		case <-time.After(c.every):
		}
	}
}

// settleStale fails, every minute, an update whose supervisor never swapped it.
func settleStale(ctx context.Context, updater *update.Updater, finish update.Finish) {
	ticker := time.NewTicker(settleEvery)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			if err := updater.SettleStale(finish); err != nil {
				slog.Warn("a stale Agent update was not settled", "error", err)
			}
		}
	}
}

func fileExists(path string) bool {
	_, err := os.Stat(path)
	return err == nil
}

// confirmOverHTTPS confirms an update with POST /v1/installed when no session opened within confirmAfter, trying
// every 10 seconds until one is accepted or a welcome confirms it.
func confirmOverHTTPS(ctx context.Context, welcomed <-chan struct{}, installed func(context.Context) error,
	confirm *confirmation, after time.Duration) {
	if after == 0 {
		after = confirmAfter
	}
	wait := after
	for {
		select {
		case <-ctx.Done():
			return
		case <-welcomed:
			return
		case <-time.After(wait):
		}
		if err := installed(ctx); err != nil {
			slog.Warn("the Agent update could not be confirmed over HTTPS", "error", err)
			wait = min(after, confirmEvery)
			continue
		}
		confirm.until(ctx, "HTTPS")
		return
	}
}

func installedBundle(store bundle.Store) *string {
	installed, err := store.Installed()
	if err != nil || installed == nil {
		return nil
	}
	return &installed.Version
}

func systemctl(ctx context.Context, args ...string) error {
	output, err := exec.CommandContext(ctx, "systemctl", args...).CombinedOutput()
	if err != nil {
		return fmt.Errorf("systemctl %v: %w: %s", args, err, output)
	}
	return nil
}

// agentCrashes is how often systemd started the Agent again since it was last restarted; 0 when systemd does not say.
func agentCrashes(ctx context.Context) int {
	output, err := exec.CommandContext(ctx, "systemctl", "show", "--property=NRestarts", "--value",
		"fastploy-agent.service").Output()
	if err != nil {
		return 0
	}
	crashes, _ := strconv.Atoi(strings.TrimSpace(string(output)))
	return crashes
}

// Supervise is `fastploy-agent supervise-update <version>`, which fastploy-agent-update@<version>.service runs; without
// a version, as fastploy-agent-update-boot.service runs it after a reboot, it starts the supervisor of the update under
// way.
func Supervise(ctx context.Context, version string) error {
	updater := &update.Updater{Paths: update.SystemPaths(), Systemctl: systemctl, Crashes: agentCrashes, Now: time.Now,
		Pause: 250 * time.Millisecond}
	if version == "" {
		return updater.StartSupervisor(ctx)
	}
	return updater.Supervise(ctx, version)
}

func valueOr[T any](value *T, fallback func() T) T {
	if value != nil {
		return *value
	}
	return fallback()
}

// Hello is the hello of the next session: this build and the Server bundle installed, the Server's keys, what it can
// do, its facts now and the documents it lost.
func Hello(ctx context.Context, host facts.Host, id *identity.Identity, serverID, version, commit string,
	installed *string, capabilities []v1.Capability, lost []v1.Kind) ([]byte, error) {
	collected, err := facts.Collect(ctx, host)
	if err != nil {
		return nil, err
	}
	return v1.Encode(v1.Hello{
		Protocol:      v1.Protocol,
		MinProtocol:   v1.MinProtocol,
		Agent:         v1.AgentBuild{Version: version, Commit: commit, Bundle: installed},
		Server:        v1.ServerKeys{ID: serverID, IdentityKey: id.IdentityKey(), SealingKey: id.SealingKey()},
		Capabilities:  capabilities,
		Facts:         collected,
		LostDocuments: lost,
	})
}

// Capabilities is what this Agent can do, sorted: the security work, the Server bundle, the cleanup, the
// volume images, the mesh and its outside probe, the hub's forwarding where the firewall can hold it, its own
// update and the Server's restart once install wrote the units systemd runs it with, the proxy document and its
// upgrade once install step 10 put fastploy-proxy's unit in place, and the workloads and network documents and the
// runtime check once install step 8 put Fastploy's containerd's unit in place, so the control plane sends this Agent
// nothing it cannot run.
func Capabilities(installed, hub, ingress, containers bool) []v1.Capability {
	capabilities := append(slices.Clone(securitywork.Capabilities), v1.CapabilityBundle, v1.CapabilityCleanup,
		v1.CapabilityVolumeImages, v1.CapabilityMesh, v1.CapabilityMeshProbe)
	if hub {
		capabilities = append(capabilities, v1.CapabilityMeshHub)
	}
	// A restart needs systemd to start the Agent again after the boot, so that it reports the restart.
	if installed {
		capabilities = append(capabilities, v1.CapabilityUpdate, v1.CapabilityReboot)
	}
	if ingress {
		capabilities = append(capabilities, v1.CapabilityProxy, v1.CapabilityProxyStopped, v1.CapabilityProxyUpgrade)
	}
	// The runtime's documents only once install step 8 put Fastploy's containerd in place: the workloads it runs, the
	// network document its containers' private addresses and names come from, the storage credentials of the
	// registry and the WAL streams it runs, its tasks with their sidecars and builds, the Compute's registry with
	// its collection, volume snapshots with the tasks that read and restore them, the volumes that grow by themselves, and the WAL streams' spools.
	if containers {
		capabilities = append(capabilities, v1.CapabilityWorkloads, v1.CapabilityNet, v1.CapabilityStorageCredentials,
			v1.CapabilityTasks, v1.CapabilityTasksSidecarVolumes, v1.CapabilityTasksSidecars, v1.CapabilityBuilds,
			v1.CapabilityBuildsScoped, v1.CapabilityRegistry,
			v1.CapabilityVolumeSnapshots, v1.CapabilityVolumeCloneReplaces, v1.CapabilityVolumeCopy,
			v1.CapabilityVolumeCopyAppVolume, v1.CapabilityVolumeGrowth, v1.CapabilityWALStreams, v1.CapabilityRuntimeCheck)
	}
	return slices.Sorted(slices.Values(capabilities))
}

// Handler serves agent:80: the work, the runtime's streams under runtime.Prefix, fastploy-proxy's statistics under
// proxy.Prefix, and the Compute's registry for the control plane under registry.Prefix.
func Handler(work, streams, ingress, computeRegistry http.Handler) http.Handler {
	return http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		if strings.HasPrefix(request.URL.Path, fpruntime.Prefix) {
			streams.ServeHTTP(response, request)
			return
		}
		if strings.HasPrefix(request.URL.Path, registry.Prefix) {
			computeRegistry.ServeHTTP(response, request)
			return
		}
		if strings.HasPrefix(request.URL.Path, proxy.Prefix) {
			ingress.ServeHTTP(response, request)
			return
		}
		work.ServeHTTP(response, request)
	})
}

// readProbes reads the outside probe's datagrams until ctx ends. A Server that cannot read them is classified NAT by
// the control plane, which is what it would be without the probe; the reason is logged.
func readProbes(ctx context.Context, read func(context.Context, func(v1.ProbeReceipt)) error,
	deliver func(v1.ProbeReceipt)) {
	if read == nil {
		read = func(ctx context.Context, deliver func(v1.ProbeReceipt)) error {
			return mesh.ReadProbes(ctx, 0, deliver)
		}
	}
	if err := read(ctx, deliver); err != nil && ctx.Err() == nil {
		slog.Warn("the outside probe's datagrams cannot be read", "error", err)
	}
}

func kick(channel chan<- struct{}) {
	select {
	case channel <- struct{}{}:
	default:
	}
}

// sendReports sends a security report once the first session opened, every 6 hours, and whenever soon asks for one.
func sendReports(ctx context.Context, welcomed, soon <-chan struct{}, security *securitywork.Executors) {
	select {
	case <-ctx.Done():
		return
	case <-welcomed:
	}
	ticker := time.NewTicker(reportEvery)
	defer ticker.Stop()
	for {
		if err := security.SendReport(ctx); err != nil && ctx.Err() == nil {
			slog.Warn("security report not sent", "error", err)
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		case <-soon:
		}
	}
}

// environmentOf is the Environment of the Replica or the task whose container holds address, for the resolver.
func environmentOf(reconciler *fpruntime.Reconciler, tasks *fpruntime.Tasks) func(netip.Addr) (string, bool) {
	return func(address netip.Addr) (string, bool) {
		if environment, ok := reconciler.EnvironmentOf(address); ok {
			return environment, ok
		}
		return tasks.EnvironmentOf(address.String())
	}
}
