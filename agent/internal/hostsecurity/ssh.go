package hostsecurity

import (
	"bufio"
	"bytes"
	"context"
	"strconv"
	"strings"
)

type SSH struct {
	Installed bool `json:"installed"`
	// Active is true while OpenSSH accepts connections, including through socket activation, where the
	// service itself only starts for a connection.
	Active                       bool   `json:"active"`
	PasswordAuthentication       string `json:"passwordAuthentication"`
	KbdInteractiveAuthentication string `json:"kbdInteractiveAuthentication"`
	PermitRootLogin              string `json:"permitRootLogin"`
	PermitEmptyPasswords         string `json:"permitEmptyPasswords"`
	PubkeyAuthentication         string `json:"pubkeyAuthentication"`
	Ports                        []int  `json:"ports"`
}

var sshUnits = []string{"ssh.socket", "ssh.service", "sshd.service"}

func collectSSH(ctx context.Context, host Host, report *Report) error {
	report.SSH = SSH{Ports: []int{}}
	if _, err := host.Stat("/usr/sbin/sshd"); err != nil {
		return nil
	}
	report.SSH.Installed = true
	// is-active exits non-zero when any unit is inactive; its output still lists every unit's state.
	states, _ := host.Run(ctx, "systemctl", "is-active", sshUnits[0], sshUnits[1], sshUnits[2])
	for _, state := range strings.Fields(string(states)) {
		report.SSH.Active = report.SSH.Active || state == "active"
	}
	return readSSHSettings(ctx, host, &report.SSH)
}

func readSSHSettings(ctx context.Context, host Host, ssh *SSH) error {
	// sshd -T refuses to print its settings without its runtime directory, which socket activation only
	// creates for the first connection. The directory is OpenSSH's own and holds nothing.
	_, _ = host.Run(ctx, "mkdir", "-p", "-m", "0755", "/run/sshd")
	output, err := host.Run(ctx, "sshd", "-T")
	if err != nil {
		return err
	}
	applySSHSettings(ssh, output)
	return nil
}

// SSHPorts are the ports OpenSSH listens on, 22 when its settings cannot be read or name none.
func SSHPorts(ctx context.Context, host Host) []int {
	var ssh SSH
	if err := readSSHSettings(ctx, host, &ssh); err != nil || len(ssh.Ports) == 0 {
		return []int{22}
	}
	return ssh.Ports
}

// applySSHSettings reads `sshd -T`, which prints the effective value of every setting after all drop-ins.
func applySSHSettings(ssh *SSH, output []byte) {
	scanner := bufio.NewScanner(bytes.NewReader(output))
	for scanner.Scan() {
		name, value, found := strings.Cut(strings.TrimSpace(scanner.Text()), " ")
		if !found {
			continue
		}
		switch name {
		case "passwordauthentication":
			ssh.PasswordAuthentication = value
		case "kbdinteractiveauthentication":
			ssh.KbdInteractiveAuthentication = value
		case "permitrootlogin":
			ssh.PermitRootLogin = value
		case "permitemptypasswords":
			ssh.PermitEmptyPasswords = value
		case "pubkeyauthentication":
			ssh.PubkeyAuthentication = value
		case "port":
			if port, err := strconv.Atoi(value); err == nil {
				ssh.Ports = append(ssh.Ports, port)
			}
		}
	}
}
