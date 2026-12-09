package hostpolicy

import (
	"context"
	"fmt"
	"strings"

	"github.com/fastploy/fastploy/agent/internal/hostsecurity"
)

const (
	// sshDropIn sorts before cloud-init's 50-cloud-init.conf. OpenSSH keeps the first value it reads for a
	// setting, so these win over a cloud image that turns password sign-in back on.
	sshDropIn = "/etc/ssh/sshd_config.d/00-fastploy-lockdown.conf"
	// sshDisabledMarker lists the OpenSSH units Strict turned off, so turning Strict off restores them.
	sshDisabledMarker = "/var/lib/fastploy/security/ssh-disabled"
)

var sshUnits = []string{"ssh.socket", "ssh.service"}

func sshSettings(passwordLogin bool) string {
	settings := []string{
		"# Managed by Fastploy lockdown. Change the lockdown on the Compute's Security tab.",
		"PermitRootLogin prohibit-password",
		"PermitEmptyPasswords no",
		"KbdInteractiveAuthentication no",
		"X11Forwarding no",
		"MaxAuthTries 4",
	}
	if !passwordLogin {
		settings = append(settings, "PasswordAuthentication no")
	}
	return strings.Join(settings, "\n") + "\n"
}

// applySSH writes the lockdown's OpenSSH settings, and for Strict turns OpenSSH off. It keeps password
// sign-in while no account has an SSH key, because turning it off would lock everyone out of SSH.
func applySSH(ctx context.Context, host Host, desired Desired) (passwordKept bool, err error) {
	if _, err := host.Stat("/usr/sbin/sshd"); err != nil {
		return false, nil
	}
	if desired.Lockdown == LockdownOff {
		return false, removeSSH(ctx, host)
	}
	keys, err := hostsecurity.KeyAccounts(host)
	if err != nil {
		return false, err
	}
	passwordKept = len(keys) == 0
	if err := writeSSHSettings(ctx, host, passwordKept); err != nil {
		return passwordKept, err
	}
	if desired.Lockdown == LockdownStrict {
		return passwordKept, disableSSH(ctx, host)
	}
	return passwordKept, enableSSH(ctx, host)
}

func writeSSHSettings(ctx context.Context, host Host, passwordLogin bool) error {
	if err := host.WriteFile(sshDropIn, []byte(sshSettings(passwordLogin)), 0o644); err != nil {
		return err
	}
	// sshd -t also needs its runtime directory, which socket activation creates only for a connection.
	_, _ = host.Run(ctx, "mkdir", "-p", "-m", "0755", "/run/sshd")
	if _, err := host.Run(ctx, "sshd", "-t"); err != nil {
		_ = host.Remove(sshDropIn)
		return fmt.Errorf("OpenSSH refused the lockdown settings: %w", err)
	}
	// A socket-activated OpenSSH reads its configuration for each connection; a running service reloads.
	_, _ = host.Run(ctx, "systemctl", "try-reload-or-restart", "ssh.service")
	return nil
}

func disableSSH(ctx context.Context, host Host) error {
	if _, err := host.Stat(sshDisabledMarker); err == nil {
		return nil
	}
	enabled := []string{}
	for _, unit := range sshUnits {
		if state, _ := host.Run(ctx, "systemctl", "is-enabled", unit); strings.TrimSpace(string(state)) == "enabled" {
			enabled = append(enabled, unit)
		}
	}
	if err := host.WriteFile(sshDisabledMarker, []byte(strings.Join(enabled, "\n")), 0o600); err != nil {
		return err
	}
	if _, err := host.Run(ctx, "systemctl", "disable", "--now", sshUnits[0], sshUnits[1]); err != nil {
		return err
	}
	_, err := host.Run(ctx, "systemctl", "mask", sshUnits[0], sshUnits[1])
	return err
}

// enableSSH turns back on the OpenSSH units Strict turned off. It leaves alone units someone else disabled.
func enableSSH(ctx context.Context, host Host) error {
	marker, err := host.ReadFile(sshDisabledMarker)
	if err != nil {
		return nil
	}
	if _, err := host.Run(ctx, "systemctl", "unmask", sshUnits[0], sshUnits[1]); err != nil {
		return err
	}
	for _, unit := range strings.Fields(string(marker)) {
		if _, err := host.Run(ctx, "systemctl", "enable", "--now", unit); err != nil {
			return err
		}
	}
	return host.Remove(sshDisabledMarker)
}

func removeSSH(ctx context.Context, host Host) error {
	if err := enableSSH(ctx, host); err != nil {
		return err
	}
	if _, err := host.Stat(sshDropIn); err != nil {
		return nil
	}
	if err := host.Remove(sshDropIn); err != nil {
		return err
	}
	_, _ = host.Run(ctx, "systemctl", "try-reload-or-restart", "ssh.service")
	return nil
}
