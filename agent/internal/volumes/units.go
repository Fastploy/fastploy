package volumes

import (
	"context"
	"errors"
	"io/fs"
)

// UnitName is the oneshot unit that attaches and mounts the volume filesystem at boot.
const UnitName = "fastploy-volumes.service"

func (v Volumes) unitFile() string { return v.Paths.Units + "/" + UnitName }

// unitContent is fastploy-volumes.service. It runs before the Agent, which stages volumes into containers, and
// before containerd, but neither requires it: a storage fault stops only volume Apps from starting, and the hello
// reports it. systemd tries again until the filesystem is mounted, and the volume Apps start then.
func (v Volumes) unitContent() string {
	return `[Unit]
Description=Fastploy volume filesystem
After=local-fs.target
Before=fastploy-agent.service fastploy-containerd.service
[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=` + v.Paths.Binary + ` boot volumes
TimeoutStartSec=10min
Restart=on-failure
RestartSec=10
[Install]
WantedBy=multi-user.target
`
}

// UnitFiles is the unit install step 6 writes, by path.
func (v Volumes) UnitFiles() map[string]string {
	return map[string]string{v.unitFile(): v.unitContent()}
}

// Install is install step 6 and its repair: the filesystem made or kept (Make), its unit written, and the unit
// enabled and started.
func (v Volumes) Install(ctx context.Context, choice Choice) (string, error) {
	detail, err := v.Make(ctx, choice)
	if err != nil {
		return "", err
	}
	content := v.unitContent()
	if current, err := v.Host.ReadFile(v.unitFile()); err != nil || string(current) != content {
		if err := v.Host.WriteFile(v.unitFile(), []byte(content), 0o644); err != nil {
			return "", err
		}
		if _, err := v.Host.Run(ctx, "systemctl", "daemon-reload"); err != nil {
			return "", err
		}
	}
	if _, err := v.Host.Run(ctx, "systemctl", "enable", "--now", UnitName); err != nil {
		return "", err
	}
	return detail, nil
}

// Installed says whether install step 6 is in place as Install leaves it for this choice: the filesystem made with
// it and mounted, the unit as written, and the unit enabled and active.
func (v Volumes) Installed(ctx context.Context, choice Choice) (bool, error) {
	rec, exists, err := v.readRecord()
	if err != nil {
		return false, err
	}
	if !exists || rec != (record{Device: choice.Device, Builds: choice.Builds, Phase: phaseMade}) {
		return false, nil
	}
	current, err := v.Host.ReadFile(v.unitFile())
	if errors.Is(err, fs.ErrNotExist) || err == nil && string(current) != v.unitContent() {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	for _, query := range [][]string{{"is-enabled", UnitName}, {"is-active", UnitName}} {
		if _, err := v.Host.Run(ctx, "systemctl", query...); err != nil {
			return false, nil
		}
	}
	return v.Mounted(ctx, choice)
}

// Uninstall is install step 6's uninstall: the unit removed and the filesystem unmounted, and erased only with erase
// (`uninstall --erase-data`), saying what it erased. The containers that use volumes are stopped before it.
func (v Volumes) Uninstall(ctx context.Context, erase bool) (string, error) {
	_, _ = v.Host.Run(ctx, "systemctl", "disable", "--now", UnitName)
	detail, err := v.Remove(ctx, erase)
	if err != nil {
		return "", err
	}
	if err := v.Host.Remove(v.unitFile()); err != nil {
		return "", err
	}
	_, err = v.Host.Run(ctx, "systemctl", "daemon-reload")
	return detail, err
}
