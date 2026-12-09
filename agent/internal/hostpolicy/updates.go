package hostpolicy

import (
	"context"
	"fmt"
	"strings"
)

// UpdatesFile holds the automatic security updates. It sorts after the distributions' 20auto-upgrades
// and 50unattended-upgrades, so its values win.
const UpdatesFile = "/etc/apt/apt.conf.d/52fastploy-updates"

// RenderUpdates is UpdatesFile turning daily security updates on or off.
func RenderUpdates(enabled bool) string {
	value := "0"
	if enabled {
		value = "1"
	}
	return fmt.Sprintf(`// Managed by Fastploy. Change it in System updates on the Compute's Security tab.
APT::Periodic::Update-Package-Lists "%[1]s";
APT::Periodic::Unattended-Upgrade "%[1]s";
// Fastploy restarts Servers itself, one at a time and with Apps moved off first.
Unattended-Upgrade::Automatic-Reboot "false";
`, value)
}

// applyAutomaticUpdates turns daily security updates on or off. Turning them on installs unattended-upgrades
// where it is missing.
func applyAutomaticUpdates(ctx context.Context, host Host, desired Desired) error {
	if desired.AutomaticUpdates == nil {
		return nil
	}
	if *desired.AutomaticUpdates {
		status, _ := host.Run(ctx, "dpkg-query", "-W", "-f=${Status}", "unattended-upgrades")
		if strings.TrimSpace(string(status)) != "install ok installed" {
			if _, err := host.Run(ctx, "apt-get", "install", "-y", "-q", "-o", "DPkg::Lock::Timeout=600", "unattended-upgrades"); err != nil {
				return err
			}
		}
	}
	return host.WriteFile(UpdatesFile, []byte(RenderUpdates(*desired.AutomaticUpdates)), 0o644)
}
