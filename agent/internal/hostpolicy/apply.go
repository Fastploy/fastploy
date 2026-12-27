package hostpolicy

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"github.com/fastploy/fastploy/agent/internal/hostsecurity"
)

// Host is the operating system the lockdown changes. Tests replace it and record every change.
type Host interface {
	hostsecurity.Host
	// WriteFile replaces a file atomically, creating its directory.
	WriteFile(path string, content []byte, mode os.FileMode) error
	Remove(path string) error
}

type systemHost struct{ hostsecurity.Host }

// SystemHost changes the real operating system.
func SystemHost() Host { return systemHost{hostsecurity.SystemHost()} }

// syncFile flushes a file or directory to the disk; tests replace it.
var syncFile = func(file *os.File) error { return file.Sync() }

// WriteFile writes the content to a file beside path, flushes it to the disk, renames it over path, and flushes the
// directory, so a crash leaves either the old file or the new one, and never loses a rename it returned from.
func (systemHost) WriteFile(path string, content []byte, mode os.FileMode) error {
	directory := filepath.Dir(path)
	if err := os.MkdirAll(directory, 0o755); err != nil {
		return err
	}
	temporary := path + ".fastploy-new"
	if err := writeSynced(temporary, content, mode); err != nil {
		_ = os.Remove(temporary)
		return err
	}
	if err := os.Rename(temporary, path); err != nil {
		return err
	}
	parent, err := os.Open(directory)
	if err != nil {
		return err
	}
	defer parent.Close()
	return syncFile(parent)
}

func writeSynced(path string, content []byte, mode os.FileMode) error {
	file, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, mode)
	if err != nil {
		return err
	}
	if _, err := file.Write(content); err != nil {
		file.Close()
		return err
	}
	if err := syncFile(file); err != nil {
		file.Close()
		return err
	}
	return file.Close()
}

func (systemHost) Remove(path string) error {
	if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}

const sysctlFile = "/etc/sysctl.d/60-fastploy-hardening.conf"

// hardenedSysctls are the kernel settings the lockdown sets; the security report reads the same names.
var hardenedSysctls = map[string]string{
	"net.ipv4.conf.all.accept_redirects":         "0",
	"net.ipv4.conf.default.accept_redirects":     "0",
	"net.ipv6.conf.all.accept_redirects":         "0",
	"net.ipv6.conf.default.accept_redirects":     "0",
	"net.ipv4.conf.all.send_redirects":           "0",
	"net.ipv4.conf.default.send_redirects":       "0",
	"net.ipv4.conf.all.accept_source_route":      "0",
	"net.ipv6.conf.all.accept_source_route":      "0",
	"net.ipv4.tcp_syncookies":                    "1",
	"net.ipv4.icmp_echo_ignore_broadcasts":       "1",
	"net.ipv4.icmp_ignore_bogus_error_responses": "1",
	"kernel.randomize_va_space":                  "2",
	"kernel.kptr_restrict":                       "1",
	"kernel.dmesg_restrict":                      "1",
	"fs.suid_dumpable":                           "0",
}

func renderSysctls() string {
	names := make([]string, 0, len(hardenedSysctls))
	for name := range hardenedSysctls {
		names = append(names, name)
	}
	sort.Strings(names)
	lines := []string{"# Managed by Fastploy lockdown."}
	for _, name := range names {
		lines = append(lines, name+" = "+hardenedSysctls[name])
	}
	return strings.Join(lines, "\n") + "\n"
}

// applySysctls sets the hardened kernel values now and at every boot. Turning the lockdown off removes the
// file; the running values stay until the next restart.
func applySysctls(ctx context.Context, host Host, desired Desired) error {
	if desired.Lockdown == LockdownOff {
		return host.Remove(sysctlFile)
	}
	if err := host.WriteFile(sysctlFile, []byte(renderSysctls()), 0o644); err != nil {
		return err
	}
	_, err := host.Run(ctx, "sysctl", "-p", sysctlFile)
	return err
}

// applyTimeSync turns on network time where the Server has a time service; TLS and two-factor codes need
// a correct clock.
func applyTimeSync(ctx context.Context, host Host, desired Desired) error {
	if desired.Lockdown != LockdownOff {
		_, _ = host.Run(ctx, "timedatectl", "set-ntp", "true")
	}
	return nil
}

// Apply brings the Server to the desired state, its firewall through firewall. Each part runs even when an earlier one
// fails, and the result names every part that did not apply.
func Apply(ctx context.Context, host Host, desired Desired, firewall Firewall) Result {
	result := Result{Revision: desired.Revision}
	if err := desired.Validate(); err != nil {
		result.Error = err.Error()
		return result
	}
	problems := []string{}
	passwordKept, err := applySSH(ctx, host, desired)
	result.SSHPasswordKept = passwordKept
	if err != nil {
		problems = append(problems, "SSH: "+err.Error())
	}
	parts := []struct {
		name  string
		apply Firewall
	}{
		{"firewall", firewall},
		{"kernel settings", applySysctls},
		{"time sync", applyTimeSync},
		{"automatic updates", applyAutomaticUpdates},
	}
	for _, part := range parts {
		if err := part.apply(ctx, host, desired); err != nil {
			problems = append(problems, fmt.Sprintf("%s: %s", part.name, err))
		}
	}
	result.Error = strings.Join(problems, "; ")
	return result
}

// Remove undoes the lockdown's part outside the firewall as its Server leaves Fastploy: nobody could turn OpenSSH on
// again from the Security tab then.
func Remove(ctx context.Context, host Host) error {
	err := errors.Join(removeSSH(ctx, host), host.Remove(sysctlFile))
	_ = host.Remove(filepath.Dir(sshDisabledMarker))
	return err
}
