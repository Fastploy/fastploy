package install

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/fastploy/fastploy/agent/internal/bundle"
	"github.com/fastploy/fastploy/agent/internal/facts"
	"github.com/fastploy/fastploy/agent/internal/hostpolicy"
	"github.com/fastploy/fastploy/agent/internal/identity"
	"github.com/fastploy/fastploy/agent/internal/preflight"
	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	"github.com/fastploy/fastploy/agent/internal/update"
	"github.com/fastploy/fastploy/agent/internal/volumes"
)

const agentUnit = "fastploy-agent.service"

// packages are what the Server needs from Ubuntu: XFS for the volume filesystem, nftables for the
// firewall, the CA certificates every TLS connection checks, the automatic security updates, and AppArmor's
// apparmor_parser, which loads a build's profile where Ubuntu restricts unprivileged user namespaces (a minimal or
// container image may leave it out).
var packages = []string{"xfsprogs", "nftables", "ca-certificates", "unattended-upgrades", "apparmor"}

// sysctls are the packages step's kernel settings, by their /proc/sys files.
var sysctls = []struct{ name, file, value string }{
	{"fs.inotify.max_user_instances", "/proc/sys/fs/inotify/max_user_instances", "8192"},
	{"fs.inotify.max_user_watches", "/proc/sys/fs/inotify/max_user_watches", "524288"},
	{"net.ipv4.ip_forward", "/proc/sys/net/ipv4/ip_forward", "1"},
}

// steps are the install steps this Agent has, in order. Each takes its number and its v1.Step name from the protocol.
// The packages come before the session: the control plane sends the Agent its firewall as soon as the session opens,
// and it needs nft.
func (r *installation) steps() []Step {
	return []Step{
		{Number: 1, Name: v1.StepPreflight, Agent: true, Apply: r.preflight, Repair: r.preflight},
		{Number: 2, Name: v1.StepEnroll, Agent: true, Check: r.enrolled, Apply: r.enroll, Uninstall: r.removeIdentity},
		{Number: 3, Name: v1.StepPackages, Check: r.packagesInPlace, Apply: r.installPackages, Repair: r.installPackages,
			Uninstall: r.removePackageSettings},
		{Number: 4, Name: v1.StepSession, Agent: true, Check: r.sessionOpen, Apply: r.openSession, Repair: r.openSession,
			Uninstall: r.removeAgent},
		{Number: 5, Name: v1.StepFirewall, Check: r.firewallInstalled, Apply: r.installFirewall,
			Repair: r.installFirewall, Uninstall: r.uninstallFirewall},
		{Number: 6, Name: v1.StepVolumes, Check: r.volumesInstalled, Apply: r.installVolumes, Repair: r.installVolumes,
			Uninstall: r.uninstallVolumes},
		{Number: 7, Name: v1.StepMesh, Check: r.meshUp, Apply: r.bringUpMesh, Repair: r.bringUpMesh,
			Uninstall: r.removeMesh},
		{Number: 8, Name: v1.StepRuntime, Check: r.runtimeInstalled, Apply: r.installRuntime, Repair: r.installRuntime,
			Uninstall: r.uninstallRuntime},
		{Number: 9, Name: v1.StepNetwork, Check: r.networkUp, Apply: r.bringUpNetwork, Repair: r.bringUpNetwork,
			Uninstall: r.removeNetwork},
		{Number: 10, Name: v1.StepProxy, Check: r.proxyInstalled, Apply: r.installProxy, Repair: r.installProxy,
			Uninstall: r.uninstallProxy},
		{Number: 11, Name: v1.StepChecks, Apply: r.check, Repair: r.check},
		{Number: 12, Name: v1.StepInstalled, Apply: r.installed, Repair: r.installed},
	}
}

// Step 1. The preflight refuses with every rule the Server fails, and always reports its fsync measurement in its detail.
func (r *installation) preflight(ctx context.Context) (Result, error) {
	report, err := preflight.Run(ctx, r.Preflight, r.Options)
	if err != nil {
		return Result{}, err
	}
	result := Result{Detail: report.Summary()}
	if !report.Passed {
		return result, errors.New("the Server does not meet Fastploy's requirements")
	}
	return result, r.saveOptions()
}

// Step 2. The Server keeps its keys through every repair, so a Server with its identity and enrollment is done.
func (r *installation) enrolled(context.Context) (bool, error) {
	id, server, err := loadEnrolled(r.Paths.Identity)
	if errors.Is(err, errNotInstalled) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	r.reporter.enrolled(id, server.ServerID)
	return true, nil
}

// enroll generates the keys, or takes those a lost answer left, enrolls them with the setup code and keeps the answer.
// The same code and keys asked again get the same answer, so a crash between the two is retried safely.
func (r *installation) enroll(ctx context.Context) (Result, error) {
	id, _, err := identity.LoadOrCreate(r.Paths.Identity)
	if err != nil {
		return Result{}, err
	}
	collected, err := facts.Collect(ctx, r.Facts)
	if err != nil {
		return Result{}, err
	}
	answer, err := r.reporter.client.Enroll(ctx, id, r.SetupCode, collected)
	if err != nil {
		return Result{}, fmt.Errorf("enrollment: %w", err)
	}
	server := identity.Server{ServerID: answer.ServerID, ComputeID: answer.ComputeID, AgentsURL: r.AgentsURL,
		EnrolledAt: time.Now().UTC(), Name: answer.Name, SetupCode: identity.SetupCodeHash(r.SetupCode)}
	if err := identity.SaveServer(r.Paths.Identity, server); err != nil {
		return Result{}, err
	}
	r.reporter.enrolled(id, answer.ServerID)
	return Result{Detail: fmt.Sprintf("Enrolled as %s.", answer.Name)}, nil
}

func (r *installation) removeIdentity(ctx context.Context) error {
	_, err := r.Host.Run(ctx, "rm", "-rf", "--one-file-system", r.Paths.Identity)
	return err
}

// Step 4. The Agent's binary and units in place, its unit and its update's boot unit enabled, and its session open.
func (r *installation) sessionOpen(ctx context.Context) (bool, error) {
	binaryChanged, err := r.binaryChanged()
	if err != nil || binaryChanged {
		return false, err
	}
	for path, content := range r.units() {
		written, err := r.Host.ReadFile(path)
		if errors.Is(err, fs.ErrNotExist) {
			return false, nil
		}
		if err != nil {
			return false, err
		}
		if !bytes.Equal(written, content) {
			return false, nil
		}
	}
	for _, unit := range []string{agentUnit, update.BootUnitName} {
		if enabled, _ := r.Host.Run(ctx, "systemctl", "is-enabled", unit); strings.TrimSpace(string(enabled)) != "enabled" {
			return false, nil
		}
	}
	if r.agentStale(ctx) {
		return false, nil
	}
	_, sessionErr := r.Host.Stat(r.Paths.SessionFile)
	return sessionErr == nil, nil
}

// agentStale says whether the Agent's running process started from another binary than the installed one. install.sh
// puts the new binary in place before it runs install from it, so the binary install runs from tells nothing: the
// running process's own (/proc/<pid>/exe, which outlives a replaced file) does. A stopped Agent is not stale.
func (r *installation) agentStale(ctx context.Context) bool {
	output, err := r.Host.Run(ctx, "systemctl", "show", "--property", "MainPID", "--value", agentUnit)
	pid := strings.TrimSpace(string(output))
	if err != nil || pid == "" || pid == "0" {
		return false
	}
	running, err := r.Host.ReadFile("/proc/" + pid + "/exe")
	if err != nil {
		// The process ended meanwhile: whatever starts next runs the installed binary.
		return false
	}
	installed, err := r.Host.ReadFile(r.Paths.Binary)
	return err != nil || sha256.Sum256(running) != sha256.Sum256(installed)
}

// units are the session step's unit files and what each holds: the Agent's own, and its update's, the supervisor's
// template, without which the Agent never names its update capability, and the boot unit that finishes an update a
// reboot interrupted.
func (r *installation) units() map[string][]byte {
	directory := filepath.Dir(r.Paths.Unit)
	return map[string][]byte{
		r.Paths.Unit: []byte(r.unitContent()),
		filepath.Join(directory, filepath.Base(update.UnitPath)): update.Unit,
		filepath.Join(directory, update.BootUnitName):            update.BootUnit,
	}
}

// openSession installs the binary and the unit, starts the Agent (restarting it when either changed) and waits for
// the control plane to welcome its session.
func (r *installation) openSession(ctx context.Context) (Result, error) {
	changed, err := r.binaryChanged()
	if err != nil {
		return Result{}, err
	}
	if changed {
		executable, err := os.ReadFile(r.Executable)
		if err != nil {
			return Result{}, err
		}
		if err := r.Host.WriteFile(r.Paths.Binary, executable, 0o755); err != nil {
			return Result{}, err
		}
	}
	// A changed unit restarts the Agent, whose next hello names the update once its unit is there.
	unitsChanged, err := r.writeUnits()
	if err != nil {
		return Result{}, err
	}
	if unitsChanged {
		changed = true
		if _, err := r.Host.Run(ctx, "systemctl", "daemon-reload"); err != nil {
			return Result{}, err
		}
	}
	if _, err := r.Host.Run(ctx, "systemctl", "enable", update.BootUnitName); err != nil {
		return Result{}, err
	}
	start := []string{"enable", "--now", agentUnit}
	if changed || r.agentStale(ctx) {
		// A restart clears the runtime directory, so the session the step waits for is the new Agent's.
		if _, err := r.Host.Run(ctx, "systemctl", "enable", agentUnit); err != nil {
			return Result{}, err
		}
		start = []string{"restart", agentUnit}
	}
	if _, err := r.Host.Run(ctx, "systemctl", start...); err != nil {
		return Result{}, err
	}
	return r.waitForSession(ctx)
}

// writeUnits writes each of the session step's unit files that differs from what it should hold, and says whether one
// did.
func (r *installation) writeUnits() (bool, error) {
	changed := false
	for path, content := range r.units() {
		written, err := r.Host.ReadFile(path)
		if err != nil && !errors.Is(err, fs.ErrNotExist) {
			return false, err
		}
		if err == nil && bytes.Equal(written, content) {
			continue
		}
		changed = true
		if err := r.Host.WriteFile(path, content, 0o644); err != nil {
			return false, err
		}
	}
	return changed, nil
}

func (r *installation) waitForSession(ctx context.Context) (Result, error) {
	deadline := r.Clock.Now().Add(r.SessionTimeout)
	for {
		if _, err := r.Host.Stat(r.Paths.SessionFile); err == nil {
			return Result{Detail: "The Agent's session with Fastploy is open."}, nil
		}
		if r.Clock.Now().After(deadline) {
			return Result{}, fmt.Errorf("the Agent did not open its session within %s; its last messages:\n%s",
				r.SessionTimeout, r.agentMessages(ctx))
		}
		if err := wait(ctx, r.Clock, r.SessionPoll); err != nil {
			return Result{}, err
		}
	}
}

// agentMessages are the running Agent's last messages, which say why what a step waits for did not come.
func (r *installation) agentMessages(ctx context.Context) string {
	journal, _ := r.Host.Run(ctx, "journalctl", "--unit", agentUnit, "--lines", "5", "--no-pager", "--output", "cat")
	return strings.TrimSpace(string(journal))
}

// binaryChanged says whether the installed binary differs from the running one, or is missing.
func (r *installation) binaryChanged() (bool, error) {
	installed, err := r.Host.ReadFile(r.Paths.Binary)
	if errors.Is(err, fs.ErrNotExist) {
		return true, nil
	}
	if err != nil {
		return false, err
	}
	running, err := os.ReadFile(r.Executable)
	if err != nil {
		return false, err
	}
	return sha256.Sum256(installed) != sha256.Sum256(running), nil
}

// unitContent is fastploy-agent.service: `fastploy-agent run`, sandboxed; its privileged work runs in transient units
// outside the sandbox. It starts again a second after a crash, however often: until then nothing answers the containers'
// DNS queries.
func (r *installation) unitContent() string {
	environment := ""
	if r.SignedHost != "" {
		environment = "Environment=FASTPLOY_AGENTS_HOST=" + r.SignedHost + "\n"
	}
	return `[Unit]
Description=Fastploy Agent
Wants=network-online.target
After=network-online.target fastploy-firewall.service fastploy-mesh.service
StartLimitIntervalSec=0
[Service]
Type=simple
ExecStart=` + r.Paths.Binary + ` run
` + environment + `Restart=always
RestartSec=1
RuntimeDirectory=fastploy-agent
NoNewPrivileges=true
PrivateTmp=true
ProtectHome=true
[Install]
WantedBy=multi-user.target
`
}

// removeAgent stops the Agent and removes its unit, its journal and choices, and its binary. The running binary may be
// the one removed: Linux keeps it until the process ends.
func (r *installation) removeAgent(ctx context.Context) error {
	_, _ = r.Host.Run(ctx, "systemctl", "disable", "--now", agentUnit)
	_, _ = r.Host.Run(ctx, "systemctl", "disable", update.BootUnitName)
	// FINALIZE's timer, which may be what runs this; its service is left to end on its own.
	_, _ = r.Host.Run(ctx, "systemctl", "disable", "--now", finalizeUnit+".timer")
	units := filepath.Dir(r.Paths.Unit)
	var failures []error
	for _, path := range []string{r.Paths.Binary, filepath.Join(units, finalizeUnit+".timer"),
		filepath.Join(units, finalizeUnit+".service")} {
		failures = append(failures, r.Host.Remove(path))
	}
	for path := range r.units() {
		failures = append(failures, r.Host.Remove(path))
	}
	_, err := r.Host.Run(ctx, "rm", "-rf", "--one-file-system", r.Paths.Agent)
	failures = append(failures, err)
	_, err = r.Host.Run(ctx, "systemctl", "daemon-reload")
	return errors.Join(append(failures, err)...)
}

// Step 3. The packages installed, the sysctl file as written and its values live, and security updates configured.
func (r *installation) packagesInPlace(ctx context.Context) (bool, error) {
	if missing := r.missingPackages(ctx); len(missing) > 0 {
		return false, nil
	}
	written, err := r.Host.ReadFile(r.Paths.Sysctl)
	if err != nil || string(written) != sysctlContent() {
		return false, nil
	}
	for _, sysctl := range sysctls {
		live, err := r.Host.ReadFile(sysctl.file)
		if err != nil || strings.TrimSpace(string(live)) != sysctl.value {
			return false, nil
		}
	}
	_, err = r.Host.Stat(r.Paths.Updates)
	return err == nil, nil
}

// installPackages installs what is missing, writes the sysctls and loads them, and turns security updates on unless
// the Compute's Security tab already chose: repair never overrides that choice.
func (r *installation) installPackages(ctx context.Context) (Result, error) {
	if missing := r.missingPackages(ctx); len(missing) > 0 {
		if err := r.configureInterrupted(ctx); err != nil {
			return Result{}, err
		}
		apt := []string{"DEBIAN_FRONTEND=noninteractive", "apt-get", "-q", "-o", "DPkg::Lock::Timeout=600"}
		if _, err := r.packages(ctx, "env", append(apt, "update")...); err != nil {
			return Result{}, err
		}
		install := append(apt, "install", "-y", "--no-install-recommends")
		if _, err := r.packages(ctx, "env", append(install, missing...)...); err != nil {
			return Result{}, err
		}
	}
	written, err := r.Host.ReadFile(r.Paths.Sysctl)
	if err != nil || string(written) != sysctlContent() {
		if err := r.Host.WriteFile(r.Paths.Sysctl, []byte(sysctlContent()), 0o644); err != nil {
			return Result{}, err
		}
	}
	if _, err := r.Host.Run(ctx, "sysctl", "-q", "-p", r.Paths.Sysctl); err != nil {
		return Result{}, err
	}
	if _, err := r.Host.Stat(r.Paths.Updates); errors.Is(err, fs.ErrNotExist) {
		if err := r.Host.WriteFile(r.Paths.Updates, []byte(hostpolicy.RenderUpdates(true)), 0o644); err != nil {
			return Result{}, err
		}
	}
	return Result{Detail: "Installed " + strings.Join(packages, ", ") + "; kernel settings and security updates in place."}, nil
}

// dpkgLockWait is how long install waits for another process's dpkg run, as apt-get's DPkg::Lock::Timeout does.
const dpkgLockWait = 10 * time.Minute

// configureInterrupted finishes what an interrupted dpkg left, which apt-get refuses to run before: a crash or a lost
// connection in the middle of an earlier install. dpkg has no lock timeout of its own, so it is tried again while
// another process holds the lock. On a sound system it does nothing.
func (r *installation) configureInterrupted(ctx context.Context) error {
	deadline := r.Clock.Now().Add(dpkgLockWait)
	for {
		_, err := r.packages(ctx, "dpkg", "--configure", "-a")
		if err == nil || !strings.Contains(err.Error(), "lock") || r.Clock.Now().After(deadline) {
			return err
		}
		if err := wait(ctx, r.Clock, r.CommandPoll); err != nil {
			return err
		}
	}
}

func (r *installation) packages(ctx context.Context, name string, args ...string) ([]byte, error) {
	if r.Packages == nil {
		return r.Host.Run(ctx, name, args...)
	}
	return r.Packages(ctx, name, args...)
}

func (r *installation) missingPackages(ctx context.Context) []string {
	missing := []string{}
	for _, name := range packages {
		status, err := r.Host.Run(ctx, "dpkg-query", "-W", "-f=${Status}", name)
		if err != nil || strings.TrimSpace(string(status)) != "install ok installed" {
			missing = append(missing, name)
		}
	}
	return missing
}

// removePackageSettings removes the files the packages step wrote. The packages stay: other software may use them.
func (r *installation) removePackageSettings(context.Context) error {
	return errors.Join(r.Host.Remove(r.Paths.Sysctl), r.Host.Remove(r.Paths.Updates))
}

func sysctlContent() string {
	var content strings.Builder
	content.WriteString("# Managed by Fastploy. Every container that watches files uses inotify, and the distribution's\n" +
		"# limits run out on a busy Server; containers and the mesh route through it.\n")
	for _, sysctl := range sysctls {
		content.WriteString(sysctl.name + " = " + sysctl.value + "\n")
	}
	return content.String()
}

// Step 5. The Agent's firewall table with the Compute's lockdown live in it, and its unit, which Fastploy's containerd
// requires.
func (r *installation) firewallInstalled(ctx context.Context) (bool, error) {
	return r.Firewall.Installed(ctx, r.Host)
}

func (r *installation) installFirewall(ctx context.Context) (Result, error) {
	if err := r.Firewall.Install(ctx, r.Host); err != nil {
		return Result{}, err
	}
	lockdown, err := r.waitForLockdown(ctx)
	if err != nil {
		return Result{}, err
	}
	if lockdown == hostpolicy.LockdownOff {
		return Result{Detail: "The firewall is loaded. The Compute's lockdown is off, so it leaves the Server's ports open."}, nil
	}
	return Result{Detail: "The firewall protects the Server's private ports."}, nil
}

// waitForLockdown waits until the live rules hold the lockdown the control plane sent the running Agent, for as long
// as waitForMesh waits and for the same reason, and returns it. The install's own table only holds what every Server
// has: without the lockdown it blocks nothing.
func (r *installation) waitForLockdown(ctx context.Context) (string, error) {
	timeout := max(r.SessionTimeout, r.Runtime.BundleTimeout)
	deadline := r.Clock.Now().Add(timeout)
	for {
		lockdown, err := r.Firewall.Check(ctx, r.Host)
		if err == nil && lockdown != "" {
			return lockdown, nil
		}
		if err == nil {
			err = errors.New("the Agent has not applied the Compute's lockdown")
		}
		if r.Clock.Now().After(deadline) {
			return "", fmt.Errorf("the firewall does not protect this Server: %w (waited %s); the Agent's last messages:\n%s",
				err, timeout, r.agentMessages(ctx))
		}
		if err := wait(ctx, r.Clock, r.SessionPoll); err != nil {
			return "", err
		}
	}
}

func (r *installation) uninstallFirewall(ctx context.Context) error {
	return errors.Join(r.Firewall.Uninstall(ctx, r.Host), hostpolicy.Remove(ctx, r.Host))
}

// Step 10. fastploy-proxy's unit, on every Server: every Server is an entrance. Its binary comes with the Server
// bundle, which the Agent installs and keeps in step.
func (r *installation) proxyInstalled(ctx context.Context) (bool, error) {
	return r.Proxy.Installed(ctx, r.Host)
}

func (r *installation) installProxy(ctx context.Context) (Result, error) {
	if err := r.Proxy.Install(ctx, r.Host); err != nil {
		return Result{}, err
	}
	return Result{Detail: "fastploy-proxy starts once the Server bundle brings it."}, nil
}

func (r *installation) uninstallProxy(ctx context.Context) error {
	return r.Proxy.Uninstall(ctx, r.Host)
}

// Step 11. The checks: a volume lives through what an App's does on the filesystem step 6 made, on every install and
// repair, so a Server whose kernel or tools cannot mount volumes is never reported installed.
func (r *installation) check(ctx context.Context) (Result, error) {
	detail, err := r.Volumes.Check(ctx)
	return Result{Detail: detail}, err
}

// Step 6. The volume filesystem on the named device or a loop file, never formatted again once made: repair and a
// second install keep it with its data.
func (r *installation) volumeChoice() volumes.Choice {
	return volumes.Choice{Device: r.Options.VolumeDevice, WipeDevice: r.Options.WipeVolumeDevice, Builds: r.Options.Builds}
}

func (r *installation) volumesInstalled(ctx context.Context) (bool, error) {
	return r.Volumes.Installed(ctx, r.volumeChoice())
}

func (r *installation) installVolumes(ctx context.Context) (Result, error) {
	detail, err := r.Volumes.Install(ctx, r.volumeChoice())
	return Result{Detail: detail}, err
}

// uninstallVolumes tells the person what --erase-data erased, or that nothing was.
func (r *installation) uninstallVolumes(ctx context.Context) error {
	detail, err := r.Volumes.Uninstall(ctx, r.EraseData)
	if detail != "" {
		fmt.Fprintln(r.Out, detail)
	}
	return err
}

// Step 8. Fastploy's containerd, from the runtime's programs of the Server bundle the running Agent keeps: the
// control plane sends bundle.apply once the session opens, and the Agent downloads and checks them.
func (r *installation) runtimeInstalled(ctx context.Context) (bool, error) {
	source, _, err := r.Runtime.Bundle.Source(r.Runtime.Architecture)
	if errors.Is(err, bundle.ErrNoBundle) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return r.Runtime.Installed(ctx, r.Host, source)
}

// installRuntime waits for the bundle, refuses one that expired or whose expiry cannot be checked, as every install
// and repair does, and puts its containerd, shim and runc in place as fastploy-containerd.service.
func (r *installation) installRuntime(ctx context.Context) (Result, error) {
	source, kept, err := r.waitForBundle(ctx)
	if err != nil {
		return Result{}, err
	}
	if err := kept.Usable(r.Clock.Now(), r.Facts.ClockSynchronized(ctx)); err != nil {
		return Result{}, err
	}
	if err := r.Runtime.Install(ctx, r.Host, source); err != nil {
		return Result{}, err
	}
	return Result{Detail: fmt.Sprintf("Fastploy's containerd %s runs from Server bundle %s.",
		kept.Runtime.Containerd.Version, kept.Version)}, nil
}

func (r *installation) waitForBundle(ctx context.Context) (string, bundle.Bundle, error) {
	deadline := r.Clock.Now().Add(r.Runtime.BundleTimeout)
	for {
		source, kept, err := r.Runtime.Bundle.Source(r.Runtime.Architecture)
		if !errors.Is(err, bundle.ErrNoBundle) {
			return source, kept, err
		}
		if r.Clock.Now().After(deadline) {
			return "", bundle.Bundle{}, fmt.Errorf("the Agent did not receive the Server bundle with the container "+
				"runtime within %s (%w); its last messages:\n%s", r.Runtime.BundleTimeout, err, r.agentMessages(ctx))
		}
		if err := wait(ctx, r.Clock, r.SessionPoll); err != nil {
			return "", bundle.Bundle{}, err
		}
	}
}

// uninstallRuntime stops every container and Fastploy's containerd, removes what step 8 put in place, and the Server
// bundle the Agent kept.
func (r *installation) uninstallRuntime(ctx context.Context) error {
	err := r.Runtime.Uninstall(ctx, r.Host)
	_, removed := r.Host.Run(ctx, "rm", "-rf", "--one-file-system", r.Runtime.Bundle.Directory)
	return errors.Join(err, removed)
}

// Step 12. The last report: the steps this Agent has are in place.
func (r *installation) installed(context.Context) (Result, error) {
	return Result{Detail: "The Agent holds its session; its packages, kernel settings, firewall, volume " +
		"filesystem, mesh and container runtime are in place."}, nil
}
