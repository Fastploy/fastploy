package securitywork

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strconv"
	"time"

	"github.com/fastploy/fastploy/agent/internal/hostpolicy"
	"github.com/fastploy/fastploy/agent/internal/hostsecurity"
	"github.com/fastploy/fastploy/agent/internal/kernel"
	"github.com/fastploy/fastploy/agent/internal/keyremoval"
)

const (
	maxSecurityReportBytes = 512 << 10
	// maxSecurityWorkBytes bounds the desired state --apply-security reads besides the blocked countries' ranges: the
	// largest Fastploy accepts, 200 firewall rules with the longest sources, is about 200 KiB.
	maxSecurityWorkBytes = 1 << 20
	maxKeyRemovalBytes   = 64 << 10
)

// updateScripts are the only commands a system update runs. Package installs wait for another apt run to finish,
// never prompt, and leave service restarts to Fastploy's restart of the whole Server.
var updateScripts = map[string]string{
	"UPDATE_SECURITY": "apt-get update -q && " +
		"{ command -v unattended-upgrade >/dev/null || apt-get install -y -q -o DPkg::Lock::Timeout=600 unattended-upgrades; } && " +
		"unattended-upgrade -v",
	"UPDATE_ALL": "apt-get update -q && " +
		"apt-get -y -q -o DPkg::Lock::Timeout=600 -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold upgrade --with-new-pkgs",
}

// SystemHost runs each step outside the Agent's sandbox, as a transient systemd unit: the Agent's own unit hides home
// directories, which the report, the lockdown and key removals read, and a package install must keep running if the
// Agent restarts.
func SystemHost() Host {
	return Host{
		CollectReport: collectReport,
		Apply:         applyOutsideSandbox,
		RemoveKey:     removeKeyOutsideSandbox,
		RunUpdate:     runUpdate,
		PrepareBoot:   kernel.PrepareBoot,
	}
}

// outsideSandbox runs this binary's mode as a transient systemd unit with input on its standard input, and returns
// its standard output.
func outsideSandbox(ctx context.Context, name, mode string, maxSeconds int, input []byte) ([]byte, error) {
	self, err := os.Executable()
	if err != nil {
		return nil, err
	}
	unit := "fastploy-" + name + "-" + strconv.FormatInt(time.Now().UnixNano(), 36)
	command := exec.CommandContext(ctx, "systemd-run",
		"--wait", "--pipe", "--quiet", "--collect",
		"--unit", unit, "--property", "RuntimeMaxSec="+strconv.Itoa(maxSeconds),
		self, mode)
	if input != nil {
		command.Stdin = bytes.NewReader(input)
	}
	var stderr bytes.Buffer
	command.Stderr = &stderr
	output, err := command.Output()
	if err != nil {
		return nil, fmt.Errorf("%w: %s", err, bytes.TrimSpace(stderr.Bytes()))
	}
	return output, nil
}

func collectReport(ctx context.Context) ([]byte, error) {
	output, err := outsideSandbox(ctx, "security-report", "--security-report", 300, nil)
	if err != nil {
		return nil, err
	}
	return validateReport(output)
}

// validateReport checks that the output is one report of this schema, so a truncated or unexpected output is never
// delivered as facts.
func validateReport(output []byte) ([]byte, error) {
	if len(output) > maxSecurityReportBytes {
		return nil, errors.New("security report is too large")
	}
	var report hostsecurity.Report
	if err := json.Unmarshal(output, &report); err != nil {
		return nil, fmt.Errorf("security report is not valid JSON: %w", err)
	}
	if report.SchemaVersion != hostsecurity.SchemaVersion {
		return nil, fmt.Errorf("security report has schema %d", report.SchemaVersion)
	}
	return output, nil
}

func applyOutsideSandbox(ctx context.Context, desired hostpolicy.Desired) (hostpolicy.Result, error) {
	input, err := json.Marshal(desired)
	if err != nil {
		return hostpolicy.Result{}, err
	}
	output, err := outsideSandbox(ctx, "security-apply", "--apply-security", 300, input)
	if err != nil {
		return hostpolicy.Result{}, err
	}
	var result hostpolicy.Result
	if err := json.Unmarshal(output, &result); err != nil {
		return hostpolicy.Result{}, fmt.Errorf("security state result is not valid JSON: %w", err)
	}
	return result, nil
}

func removeKeyOutsideSandbox(ctx context.Context, request keyremoval.Request) (keyremoval.Result, error) {
	input, err := json.Marshal(request)
	if err != nil {
		return keyremoval.Result{}, err
	}
	output, err := outsideSandbox(ctx, "ssh-key-removal", "--remove-ssh-key", 120, input)
	if err != nil {
		return keyremoval.Result{}, err
	}
	var result keyremoval.Result
	if err := json.Unmarshal(output, &result); err != nil {
		return keyremoval.Result{}, fmt.Errorf("key removal result is not valid JSON: %w", err)
	}
	return result, nil
}

// runUpdate runs one of the fixed update scripts as a transient systemd unit, which keeps running if the Agent
// restarts, so a package install is never cut off halfway.
func runUpdate(ctx context.Context, action string) (string, error) {
	script, ok := updateScripts[action]
	if !ok {
		return "", fmt.Errorf("unknown operation %q", action)
	}
	unit := "fastploy-system-update-" + strconv.FormatInt(time.Now().UnixNano(), 36)
	command := exec.CommandContext(ctx, "systemd-run",
		"--wait", "--pipe", "--quiet", "--collect",
		"--unit", unit, "--property", "RuntimeMaxSec=3600",
		"--setenv", "DEBIAN_FRONTEND=noninteractive",
		"--setenv", "NEEDRESTART_SUSPEND=1",
		"--setenv", "APT_LISTCHANGES_FRONTEND=none",
		"/bin/sh", "-c", script)
	output, err := command.CombinedOutput()
	return string(output), err
}

// ApplySecurity reads the desired state from in, applies it with firewall as the Server's firewall, and writes the
// result. It is the --apply-security mode.
func ApplySecurity(ctx context.Context, in io.Reader, out io.Writer, firewall hostpolicy.Firewall) error {
	var desired hostpolicy.Desired
	if err := json.NewDecoder(io.LimitReader(in, maxCountryRangesBytes+maxSecurityWorkBytes)).Decode(&desired); err != nil {
		return err
	}
	return json.NewEncoder(out).Encode(hostpolicy.Apply(ctx, hostpolicy.SystemHost(), desired, firewall))
}

// WriteSecurityReport collects a report and writes it as JSON. It is the --security-report mode.
func WriteSecurityReport(ctx context.Context, out io.Writer) error {
	return json.NewEncoder(out).Encode(hostsecurity.Collect(ctx, hostsecurity.SystemHost(), time.Now()))
}

// RemoveSSHKey reads one request from in, removes the key, and writes the result. It is the --remove-ssh-key mode.
func RemoveSSHKey(ctx context.Context, in io.Reader, out io.Writer) error {
	var request keyremoval.Request
	if err := json.NewDecoder(io.LimitReader(in, maxKeyRemovalBytes)).Decode(&request); err != nil {
		return err
	}
	return json.NewEncoder(out).Encode(keyremoval.Remove(ctx, hostsecurity.SystemHost(), request))
}
