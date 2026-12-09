// Package preflight is install step 1: the checks a Server must pass before Fastploy changes anything on it, and the
// fsync measurement the control plane records. `fastploy-agent preflight` runs it alone and prints the report as JSON;
// install and repair run it first and stop when it refuses.
package preflight

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/fastploy/fastploy/agent/internal/volumes"
)

// The checks, in order, by the names each refusal starts with.
const (
	CheckOS             = "OS"
	CheckArchitecture   = "Architecture"
	CheckResources      = "Resources"
	CheckUfw            = "ufw"
	CheckCgroups        = "cgroups"
	CheckKernelModules  = "Kernel modules"
	CheckRuntimes       = "Container runtimes"
	CheckClock          = "Clock"
	CheckAddresses      = "Addresses"
	CheckPorts          = "Ports"
	CheckVolumeDevice   = "Volume device"
	CheckLoopFile       = "Loop file"
	CheckFsync          = "fsync"
	defaultDataLocation = "/var/lib"
)

// Options are the install's choices the checks depend on; install keeps them for repair (install.json).
type Options struct {
	// Installed skips what a Fastploy Server has by design: its own ports and routes. The volume checks are skipped
	// only once the record says the volume filesystem is made, which repair and a second install never format again.
	Installed bool `json:"-"`
	// Builds is the Builds role: BuildKit's cache and images live on the root, so loop mode keeps a larger reserve.
	Builds bool `json:"builds"`
	// VolumeDevice is the named device for the volume filesystem (`--volume-device`), empty for loop mode.
	VolumeDevice string `json:"volumeDevice"`
	// WipeVolumeDevice allows a device that holds a partition table or a filesystem (`--wipe-volume-device`).
	WipeVolumeDevice bool `json:"wipeVolumeDevice"`
	// DataLocation is the filesystem whose free space and type count, /var/lib unless a test names another.
	DataLocation string `json:"-"`
}

// Check is one row of the report. Value is what was found; Refusal, set when the check failed, says what is needed.
type Check struct {
	Name    string `json:"name"`
	Passed  bool   `json:"passed"`
	Value   string `json:"value"`
	Refusal string `json:"refusal,omitempty"`
}

// Message is the check's refusal as one line that names the rule and the value, as install prints and reports it.
func (c Check) Message() string {
	return c.Name + ": " + c.Value + ", " + c.Refusal
}

// Report is the preflight's outcome: every check, and the fsync measurement, null when the root could not be measured.
type Report struct {
	Passed bool    `json:"passed"`
	Checks []Check `json:"checks"`
	Fsync  *Fsync  `json:"fsync"`
	// Loop is loop mode's computed sizes, null with a named device or on an installed Server.
	Loop *volumes.LoopPlan `json:"loop"`
}

// Refusals are the failed checks' messages, in check order.
func (r Report) Refusals() []string {
	refusals := []string{}
	for _, check := range r.Checks {
		if !check.Passed {
			refusals = append(refusals, check.Message())
		}
	}
	return refusals
}

// Summary is the report as the progress detail of the preflight step: every refusal, or the fsync measurement.
func (r Report) Summary() string {
	if refusals := r.Refusals(); len(refusals) > 0 {
		return strings.Join(refusals, "\n")
	}
	for _, check := range r.Checks {
		if check.Name == CheckFsync {
			return "Every check passed. fsync p99: " + check.Value + "."
		}
	}
	return "Every check passed."
}

// Run runs every check against host. It never stops at the first refusal, so one run shows everything to fix.
func Run(ctx context.Context, host Host, options Options) (Report, error) {
	if options.DataLocation == "" {
		options.DataLocation = defaultDataLocation
	}
	facts, err := host.Facts(ctx)
	if err != nil {
		return Report{}, fmt.Errorf("the Server's facts: %w", err)
	}
	report := Report{Checks: []Check{
		checkOS(facts),
		checkArchitecture(facts),
		checkResources(host, facts, options),
		checkUfw(ctx, host),
		checkCgroups(host),
		checkKernelModules(ctx, host),
		checkRuntimes(ctx, host),
		checkClock(facts),
	}}
	if !options.Installed {
		report.Checks = append(report.Checks, checkAddresses(ctx, host), checkPorts(host))
	}
	// Only a volume filesystem made and in use is left alone: until then step 6 or repair may still format the
	// target, so it is checked on an enrolled Server too.
	if record, err := host.ReadFile(volumes.SystemPaths().State); err != nil || !volumes.IsMade(record) {
		if options.VolumeDevice != "" {
			report.Checks = append(report.Checks, checkVolumeDevice(ctx, host, options))
		} else {
			check, plan := checkLoopFile(host, options)
			report.Checks = append(report.Checks, check)
			report.Loop = plan
		}
	}
	fsync, check := measureFsync(ctx, host, options.DataLocation)
	report.Fsync = fsync
	report.Checks = append(report.Checks, check)
	report.Passed = len(report.Refusals()) == 0
	return report, nil
}

func passed(name, value string) Check { return Check{Name: name, Passed: true, Value: value} }

func refused(name, value, refusal string) Check {
	return Check{Name: name, Value: value, Refusal: refusal}
}

// milliseconds prints a latency as the report shows it, "2.1 ms".
func milliseconds(latency time.Duration) string {
	return fmt.Sprintf("%.1f ms", float64(latency.Microseconds())/1000)
}
