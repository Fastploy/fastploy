package install

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"os"
	"os/exec"
	"runtime"
	"slices"
	"strings"
	"time"

	"github.com/fastploy/fastploy/agent/internal/bundle"
	"github.com/fastploy/fastploy/agent/internal/facts"
	"github.com/fastploy/fastploy/agent/internal/firewall"
	"github.com/fastploy/fastploy/agent/internal/hostpolicy"
	"github.com/fastploy/fastploy/agent/internal/identity"
	"github.com/fastploy/fastploy/agent/internal/mesh"
	"github.com/fastploy/fastploy/agent/internal/preflight"
	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	"github.com/fastploy/fastploy/agent/internal/proxy"
	fpruntime "github.com/fastploy/fastploy/agent/internal/runtime"
	"github.com/fastploy/fastploy/agent/internal/statefile"
	"github.com/fastploy/fastploy/agent/internal/volumes"
	"github.com/fastploy/fastploy/agent/internal/work"
)

// Config is what install, repair and uninstall need. SystemConfig fills in the running Server; tests replace parts.
type Config struct {
	// AgentsURL is https://agents.<platform domain>, which install.sh passes; repair reads it from server.json.
	AgentsURL string
	// SetupCode is the single-use code install enrolls with. It is never printed or logged.
	SetupCode string
	// SignedHost binds signed requests to agents.<platform domain> when AgentsURL is a development address.
	SignedHost string
	// Options are the preflight's inputs, which install keeps for repair.
	Options preflight.Options
	// EraseData lets uninstall erase the volume filesystem (install step 6).
	EraseData bool
	// KeepAgent leaves the Agent, its identity and its session in place on uninstall, so it can report the cleanup
	// and be finalized later, as the cleanup work's UNINSTALL does.
	KeepAgent bool
	// FinalizeWork is the FINALIZE work item whose result uninstall waits to see delivered, for up to FinalizeWait,
	// before it removes the journal that holds it (`uninstall --finalize <work ID>`).
	FinalizeWork string
	FinalizeWait time.Duration

	Out       io.Writer
	Host      hostpolicy.Host
	Preflight preflight.Host
	Facts     facts.Host
	Firewall  Firewall
	Volumes   Volumes
	Mesh      Mesh
	Network   Network
	Proxy     Proxy
	Runtime   Runtime
	Paths     Paths
	// Erase is what --erase-data removes after every step was undone.
	Erase Erase
	// Executable is the running binary, which the session step installs.
	Executable string
	// SessionTimeout is how long the session step waits for the session to open, checking every SessionPoll.
	SessionTimeout time.Duration
	SessionPoll    time.Duration
	// RetryDelay is the wait between attempts of a progress report.
	RetryDelay time.Duration
	// Packages runs dpkg and apt-get, which may take many minutes on a slow mirror, longer than Host.Run allows;
	// Host.Run when nil. CommandPoll is the wait before trying dpkg again while another process holds its lock.
	Packages    func(ctx context.Context, name string, args ...string) ([]byte, error)
	CommandPoll time.Duration
	// Clock is the time install waits on; SystemClock unless a test replaces it, so no test waits for real time.
	Clock Clock
}

// Clock is the time install, repair and uninstall read and wait on.
type Clock interface {
	Now() time.Time
	After(time.Duration) <-chan time.Time
}

type systemClock struct{}

func (systemClock) Now() time.Time                         { return time.Now() }
func (systemClock) After(d time.Duration) <-chan time.Time { return time.After(d) }

// SystemClock is the real time.
var SystemClock Clock = systemClock{}

func wait(ctx context.Context, clock Clock, d time.Duration) error {
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-clock.After(d):
		return nil
	}
}

// Firewall is the install's firewall step: the Agent's nftables table.
type Firewall struct {
	Installed func(context.Context, hostpolicy.Host) (bool, error)
	Install   func(context.Context, hostpolicy.Host) error
	// Check reads the live rules, and fails unless they are the ones the Agent loaded. It returns the lockdown they
	// hold, empty before the running Agent applied the control plane's first.
	Check     func(context.Context, hostpolicy.Host) (string, error)
	Uninstall func(context.Context, hostpolicy.Host) error
}

// SystemFirewall is the running Server's table (package firewall).
func SystemFirewall() Firewall {
	return Firewall{Installed: firewall.Installed, Install: firewall.Install, Check: firewall.Check,
		Uninstall: firewall.Uninstall}
}

// Proxy is install step 10: fastploy-proxy's unit (package proxy). The Agent installs its binary from the Server
// bundle, and the unit starts once it is there.
type Proxy struct {
	Installed func(context.Context, hostpolicy.Host) (bool, error)
	Install   func(context.Context, hostpolicy.Host) error
	Uninstall func(context.Context, hostpolicy.Host) error
}

// SystemProxy is the running Server's fastploy-proxy.
func SystemProxy() Proxy {
	paths := proxy.SystemPaths()
	return Proxy{
		Installed: func(_ context.Context, host hostpolicy.Host) (bool, error) { return proxy.UnitInstalled(host, paths) },
		Install:   func(ctx context.Context, host hostpolicy.Host) error { return proxy.InstallUnit(ctx, host, paths) },
		Uninstall: func(ctx context.Context, host hostpolicy.Host) error { return proxy.Uninstall(ctx, host, paths) },
	}
}

// Volumes is install step 6: the volume filesystem (package volumes).
type Volumes struct {
	Installed func(context.Context, volumes.Choice) (bool, error)
	Install   func(context.Context, volumes.Choice) (string, error)
	// Uninstall says what it erased, if anything.
	Uninstall func(ctx context.Context, erase bool) (string, error)
	// Check is step 11's: a volume made, mounted, written, read and deleted on the filesystem step 6 made.
	Check func(context.Context) (string, error)
}

// Runtime is install step 8: Fastploy's containerd, from the runtime's programs of the Server bundle the running
// Agent keeps (package runtime).
type Runtime struct {
	Installed func(ctx context.Context, host hostpolicy.Host, source string) (bool, error)
	Install   func(ctx context.Context, host hostpolicy.Host, source string) error
	Uninstall func(ctx context.Context, host hostpolicy.Host) error
	// Bundle is where the running Agent keeps the Server bundle bundle.apply brought it after its session opened.
	Bundle bundle.Store
	// Architecture is the Server's, whose programs the bundle holds.
	Architecture string
	// BundleTimeout is how long step 8 waits for the bundle, checking every SessionPoll.
	BundleTimeout time.Duration
}

// Paths are where the Agent keeps itself on a Server.
type Paths struct {
	Identity string
	// Agent holds the work journal and install.json.
	Agent   string
	Journal string
	// Data and Config are the directories uninstall removes once they are empty.
	Data   string
	Config string
	Binary string
	Unit   string
	// SessionFile is written by `fastploy-agent run` at each welcome, in its runtime directory.
	SessionFile string
	Sysctl      string
	Updates     string
}

// SystemPaths are the running Server's.
func SystemPaths() Paths {
	return Paths{
		Identity:    "/var/lib/fastploy/identity",
		Agent:       "/var/lib/fastploy/agent",
		Journal:     "/var/lib/fastploy/agent/journal",
		Data:        "/var/lib/fastploy",
		Config:      "/etc/fastploy",
		Binary:      "/usr/local/bin/fastploy-agent",
		Unit:        "/etc/systemd/system/" + agentUnit,
		SessionFile: SessionFile,
		Sysctl:      "/etc/sysctl.d/90-fastploy.conf",
		Updates:     hostpolicy.UpdatesFile,
	}
}

// SessionFile is where `fastploy-agent run` records its session each time the control plane welcomes it.
const SessionFile = "/run/fastploy-agent/session"

// SystemConfig is the running Server's hosts, paths and timings, for the choices in config.
func SystemConfig(config Config) (Config, error) {
	executable, err := os.Executable()
	if err != nil {
		return Config{}, err
	}
	config.Out = os.Stdout
	config.Host = hostpolicy.SystemHost()
	config.Preflight = preflight.SystemHost()
	config.Facts = facts.SystemHost()
	config.Firewall = SystemFirewall()
	system := volumes.System()
	config.Volumes = Volumes{Installed: system.Installed, Install: system.Install, Uninstall: system.Uninstall,
		Check: volumes.SystemImages(nil).Check}
	config.Mesh = Mesh{Paths: mesh.SystemPaths(), Link: mesh.IPLink{Run: config.Host.Run}}
	config.Network = SystemNetwork(config.Host)
	config.Proxy = SystemProxy()
	containerd := fpruntime.SystemInstallPaths()
	config.Runtime = Runtime{
		Installed: func(ctx context.Context, host hostpolicy.Host, source string) (bool, error) {
			return fpruntime.Installed(ctx, host, containerd, source)
		},
		Install: func(ctx context.Context, host hostpolicy.Host, source string) error {
			return fpruntime.Install(ctx, host, containerd, source)
		},
		// The build's AppArmor profile goes with the runtime that loaded it.
		Uninstall: func(ctx context.Context, host hostpolicy.Host) error {
			return errors.Join(fpruntime.Uninstall(ctx, host, containerd), (&fpruntime.AppArmor{}).Remove())
		},
		Bundle: bundle.SystemStore(), Architecture: runtime.GOARCH, BundleTimeout: 10 * time.Minute,
	}
	config.Paths = SystemPaths()
	config.Erase = SystemErase()
	config.Executable = executable
	config.SessionTimeout = 2 * time.Minute
	config.SessionPoll = time.Second
	config.RetryDelay = 2 * time.Second
	config.Packages = runPackages
	config.CommandPoll = 5 * time.Second
	config.FinalizeWait = 10 * time.Minute
	config.Clock = SystemClock
	return config, nil
}

// packagesTimeout bounds one dpkg or apt-get run: the lock timeout apt waits, and a slow mirror after it.
const packagesTimeout = 30 * time.Minute

// runPackages runs dpkg or apt-get without a terminal, in the C locale, for up to packagesTimeout.
func runPackages(ctx context.Context, name string, args ...string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, packagesTimeout)
	defer cancel()
	command := exec.CommandContext(ctx, name, args...)
	command.Env = append(os.Environ(), "LANG=C", "LC_ALL=C", "DEBIAN_FRONTEND=noninteractive")
	var stderr bytes.Buffer
	command.Stderr = &stderr
	output, err := command.Output()
	if err != nil {
		return output, fmt.Errorf("%s: %w: %s", name, err, strings.TrimSpace(stderr.String()))
	}
	return output, nil
}

// installation is one run of install, repair or uninstall.
type installation struct {
	Config
	reporter *progressReporter
}

// RunInstall installs Fastploy on the Server, or, on a Server that is already installed, checks every step and
// changes nothing that is in place.
func RunInstall(ctx context.Context, config Config) error {
	client, err := identity.NewClient(config.AgentsURL, config.SignedHost)
	if err != nil {
		return err
	}
	run := &installation{Config: config, reporter: &progressReporter{out: config.Out, client: client,
		code: config.SetupCode, retryDelay: config.RetryDelay, clock: config.Clock}}
	id, server, err := loadEnrolled(config.Paths.Identity)
	switch {
	case err == nil:
		// A Server installed before keeps its own state, ports and volume filesystem, the choices it was installed
		// with, and its code is spent: it reports as itself from the first step.
		kept, err := config.loadOptions()
		if err != nil && (!errors.Is(err, statefile.ErrDamaged) || config.Options.VolumeDevice == "") {
			return err
		}
		if err == nil {
			run.Options = kept
		}
		run.Options.Installed = true
		run.reporter.enrolled(id, server.ServerID)
		if config.SetupCode != "" && server.SetupCode != "" && identity.SetupCodeHash(config.SetupCode) != server.SetupCode {
			fmt.Fprintf(config.Out, "This Server is already enrolled as %s; this setup code was not used. To move the "+
				"Server to another Compute, run `fastploy-agent uninstall` first, then the new command.\n", server.Name)
		}
		if err := run.stillEnrolled(ctx); err != nil {
			return err
		}
	case !errors.Is(err, errNotInstalled):
		return fmt.Errorf("the Server's enrollment: %w", err)
	case config.SetupCode == "":
		return errors.New("a setup code is needed: copy the command from Add Server in Fastploy")
	}
	if err := Install(ctx, run.steps(), run.reporter); err != nil {
		return err
	}
	fmt.Fprintln(config.Out, "Fastploy is installed on this Server.")
	return nil
}

// stillEnrolled refuses to go on with an identity the control plane no longer accepts: the Server was revoked or
// removed, and only a new identity, after uninstall, can join again. It asks with the first report; a control plane
// that cannot be reached decides nothing, and the install goes on.
func (r *installation) stillEnrolled(ctx context.Context) error {
	err := r.reporter.send(ctx, v1.Progress{Step: v1.StepPreflight, State: v1.ProgressRunning})
	var refused *identity.RefusedError
	if errors.As(err, &refused) && refused.Status == http.StatusUnauthorized {
		return errors.New("Fastploy refuses this Server's identity: it was removed or revoked. To install it " +
			"again, run `fastploy-agent uninstall` first, then the command from Add Server")
	}
	return nil
}

// RunRepair runs every step's repair on an installed Server, with the choices install kept.
func RunRepair(ctx context.Context, config Config) error {
	id, server, err := loadEnrolled(config.Paths.Identity)
	if err != nil {
		return err
	}
	if config.Options, err = config.loadOptions(); err != nil {
		return err
	}
	// Written again where they came from the volume filesystem's record.
	if err := config.saveOptions(); err != nil {
		return err
	}
	config.Options.Installed = true
	client, err := identity.NewClient(server.AgentsURL, config.SignedHost)
	if err != nil {
		return err
	}
	run := &installation{Config: config, reporter: &progressReporter{out: config.Out, client: client,
		retryDelay: config.RetryDelay, clock: config.Clock}}
	run.reporter.enrolled(id, server.ServerID)
	if err := Repair(ctx, run.steps(), run.reporter); err != nil {
		return err
	}
	fmt.Fprintln(config.Out, "Fastploy is repaired on this Server.")
	return nil
}

// RunUninstall undoes every step, or every step but the Agent's own with KeepAgent. It needs no control plane.
func RunUninstall(ctx context.Context, config Config) error {
	if config.FinalizeWork != "" {
		config.awaitDelivery(ctx)
	}
	run := &installation{Config: config, reporter: &progressReporter{out: config.Out}}
	steps := run.steps()
	if config.KeepAgent {
		// The running Agent stopped applying documents before it started this (agentrun's retirement).
		steps = slices.DeleteFunc(steps, func(step Step) bool { return step.Agent })
	} else {
		// The Agent stops first: a document it applied while the steps were undone would put back what they removed.
		_, _ = config.Host.Run(ctx, "systemctl", "disable", "--now", agentUnit)
	}
	err := Uninstall(ctx, steps)
	if config.EraseData {
		err = errors.Join(err, run.eraseLeftovers(ctx))
	}
	if !config.KeepAgent {
		for _, directory := range []string{config.Paths.Data, config.Paths.Config} {
			// Only what is empty goes: the volume filesystem stays unless erased (install step 6).
			_, _ = config.Host.Run(ctx, "rmdir", "--ignore-fail-on-non-empty", directory)
		}
	}
	if err != nil {
		return err
	}
	fmt.Fprintln(config.Out, "Fastploy is removed from this Server.")
	return nil
}

// awaitDelivery waits until the control plane accepted FinalizeWork's result, which the Agent sends until it does,
// after a reboot too, or until FinalizeWait passed: a control plane that is gone must not keep the Agent forever.
func (c Config) awaitDelivery(ctx context.Context) {
	deadline := c.Clock.Now().Add(c.FinalizeWait)
	for c.Clock.Now().Before(deadline) {
		if delivered, err := work.Delivered(c.Paths.Journal, c.FinalizeWork); err != nil || delivered {
			return
		}
		if wait(ctx, c.Clock, c.SessionPoll) != nil {
			return
		}
	}
	fmt.Fprintln(c.Out, "The control plane did not take FINALIZE's result in time: removing the Agent all the same.")
}

func loadEnrolled(directory string) (*identity.Identity, identity.Server, error) {
	id, err := identity.Load(directory)
	if err == nil {
		var server identity.Server
		if server, err = identity.LoadServer(directory); err == nil {
			return id, server, nil
		}
	}
	if errors.Is(err, identity.ErrNoIdentity) {
		return nil, identity.Server{}, errNotInstalled
	}
	return nil, identity.Server{}, err
}

// errNotInstalled: the Server has no identity or no enrollment yet.
var errNotInstalled = errors.New("this Server is not installed: run the command from Add Server in Fastploy")

func (c Config) optionsFile() string { return c.Paths.Agent + "/install.json" }

// loadOptions are the choices install kept. While their file is damaged, the volume filesystem's record still holds
// them, the device and the Builds role; with both damaged, a loop file says that no device was named, and without one
// only the person installing knows the device.
func (c Config) loadOptions() (preflight.Options, error) {
	var options preflight.Options
	data, err := c.Host.ReadFile(c.optionsFile())
	if errors.Is(err, fs.ErrNotExist) {
		return options, nil
	}
	if err != nil {
		return options, err
	}
	damaged := json.Unmarshal(data, &options)
	if damaged == nil {
		return options, nil
	}
	record, err := c.Host.ReadFile(volumes.SystemPaths().State)
	if choice, readable := volumes.ChoiceOf(record); err == nil && readable {
		return preflight.Options{Builds: choice.Builds, VolumeDevice: choice.Device}, nil
	}
	if _, err := c.Host.Stat(volumes.SystemPaths().LoopFile); err == nil {
		return preflight.Options{}, nil
	}
	return preflight.Options{}, fmt.Errorf("%w; run the command that installed this Server again, with --volume-device "+
		"naming the device that holds its volumes: they are kept", statefile.Damaged(c.optionsFile(), damaged))
}

// saveOptions keeps the install's choices for repair, writing only when they changed.
func (c Config) saveOptions() error {
	data, err := json.MarshalIndent(c.Options, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	if current, err := c.Host.ReadFile(c.optionsFile()); err == nil && bytes.Equal(current, data) {
		return nil
	}
	return c.Host.WriteFile(c.optionsFile(), data, 0o600)
}
