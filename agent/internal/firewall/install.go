package firewall

import (
	"context"
	"crypto/md5"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io/fs"
	"path/filepath"
	"strings"

	"github.com/fastploy/fastploy/agent/internal/hostpolicy"
)

const (
	agentBinary = "/usr/local/bin/fastploy-agent"
	unitName    = "fastploy-firewall.service"
	unitFile    = "/etc/systemd/system/" + unitName
	// nftablesDropIn makes Ubuntu's nftables.service load the system's configuration and Fastploy's table together,
	// and never flush the ruleset when it stops.
	nftablesDropIn = "/etc/systemd/system/nftables.service.d/10-fastploy-firewall.conf"
)

// containerdUnit is Fastploy's containerd, which must never start without the table: the firewall's unit
// orders itself before it, and containerd's own unit checks that the rules are live.
const containerdUnit = "fastploy-containerd.service"

// The Agent, the proxy and containerd wait for this unit at boot, so an nft that hangs may hold them up for a minute
// at most. Each try of containerd's starts this unit again while it is not active, so systemd counts no starts.
const unitContent = `[Unit]
Description=Fastploy firewall
DefaultDependencies=no
Before=network-pre.target ` + containerdUnit + `
Wants=network-pre.target
After=local-fs.target nftables.service
StartLimitIntervalSec=0
[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=` + agentBinary + ` boot firewall
TimeoutStartSec=1min
[Install]
WantedBy=multi-user.target
`

const nftablesDropInContent = `[Service]
ExecStart=
ExecStart=` + agentBinary + ` boot nftables
ExecReload=
ExecReload=` + agentBinary + ` boot nftables
ExecStop=
`

// UnitFiles are the units the install's firewall step writes, by path.
func UnitFiles() map[string]string {
	return map[string]string{unitFile: unitContent, nftablesDropIn: nftablesDropInContent}
}

// Install puts the table on the Server and keeps it there (the install's firewall step). It is safe to run again: a
// second run changes nothing, and a repair renders the table again from the state it keeps. It refuses a system
// nftables configuration that would flush other owners' rules before it changes anything.
func Install(ctx context.Context, host hostpolicy.Host) error {
	if err := locked(func() error { return install(ctx, host) }); err != nil {
		return err
	}
	// Outside the lock: starting the unit runs `boot firewall`, which takes it.
	_, err := host.Run(ctx, "systemctl", "enable", "--now", unitName)
	return err
}

// Installed says whether the install's firewall step is done: its unit and nftables' drop-in as written, the unit
// enabled, and the control plane's lockdown live. Repair renders the table again; this only decides whether install
// has anything to do.
func Installed(ctx context.Context, host hostpolicy.Host) (bool, error) {
	files := UnitFiles()
	files[combinedFile] = combinedContent
	for path, content := range files {
		current, err := host.ReadFile(path)
		if errors.Is(err, fs.ErrNotExist) {
			return false, nil
		}
		if err != nil {
			return false, err
		}
		if string(current) != content {
			return false, nil
		}
	}
	if _, err := host.Stat(tableFile); err != nil {
		return false, nil
	}
	if output, err := host.Run(ctx, "systemctl", "is-enabled", unitName); err != nil || strings.TrimSpace(string(output)) != "enabled" {
		return false, nil
	}
	lockdown, err := Check(ctx, host)
	return err == nil && lockdown != "", nil
}

func install(ctx context.Context, host hostpolicy.Host) error {
	if _, err := host.Stat(nft); err != nil {
		return errors.New("nftables is required to protect the Server's ports")
	}
	if err := scopePackagedConfig(ctx, host); err != nil {
		return err
	}
	if err := checkPolicy(host, systemConfig, 0); err != nil {
		return err
	}
	state, _, err := usableState(ctx, host)
	if err != nil {
		return err
	}
	if err := commit(ctx, host, state); err != nil {
		return err
	}
	if err := host.WriteFile(combinedFile, []byte(combinedContent), 0o600); err != nil {
		return err
	}
	if _, err := host.Run(ctx, nft, "-c", "-f", combinedFile); err != nil {
		return fmt.Errorf("the system's nftables configuration and Fastploy's table do not load together: %w", err)
	}
	for path, content := range UnitFiles() {
		if err := host.WriteFile(path, []byte(content), 0o644); err != nil {
			return err
		}
	}
	_, err = host.Run(ctx, "systemctl", "daemon-reload")
	return err
}

// scopePackagedConfig takes the global flush out of Ubuntu's packaged /etc/nftables.conf, which would otherwise
// remove Fastploy's table, and every other owner's, whenever nftables.service starts or reloads. The packaged file is kept, and
// a configuration someone changed is left alone: checkPolicy refuses it if it still flushes.
func scopePackagedConfig(ctx context.Context, host hostpolicy.Host) error {
	content, err := host.ReadFile(systemConfig)
	if err != nil {
		return fmt.Errorf("nftables configuration is missing: %w", err)
	}
	if !packaged(ctx, host, content) || !hasPackagedFlush(string(content)) {
		return nil
	}
	if _, err := host.Stat(savedConfig); err == nil {
		return errChangedSinceInstall
	}
	if err := host.WriteFile(savedConfig, content, 0o644); err != nil {
		return err
	}
	kept := []string{}
	for _, line := range strings.Split(string(content), "\n") {
		if !packagedFlush.MatchString(line) {
			kept = append(kept, line)
		}
	}
	scoped := []byte(strings.Join(kept, "\n"))
	if err := host.WriteFile(systemConfig, scoped, 0o644); err != nil {
		return err
	}
	return host.WriteFile(managedHash, []byte(sha256Hex(scoped)+"\n"), 0o600)
}

// packaged is whether content is the file the nftables package installed, by the MD5 dpkg records for it.
func packaged(ctx context.Context, host hostpolicy.Host, content []byte) bool {
	output, err := host.Run(ctx, "dpkg-query", "-W", "-f=${Conffiles}\n", "nftables")
	if err != nil {
		return false
	}
	sum := md5.Sum(content)
	for _, line := range strings.Split(string(output), "\n") {
		if fields := strings.Fields(line); len(fields) >= 2 && fields[0] == systemConfig {
			return fields[1] == hex.EncodeToString(sum[:])
		}
	}
	return false
}

func hasPackagedFlush(content string) bool {
	for _, line := range strings.Split(content, "\n") {
		if packagedFlush.MatchString(line) {
			return true
		}
	}
	return false
}

func sha256Hex(content []byte) string {
	sum := sha256.Sum256(content)
	return hex.EncodeToString(sum[:])
}

// LoadSystem is nftables.service's start and reload: the system's configuration and Fastploy's table in one nft
// transaction, after checking that the configuration, and every file it includes, still does not flush the ruleset.
// An unsafe or invalid configuration changes nothing that is live.
func LoadSystem(ctx context.Context, host hostpolicy.Host) error {
	if err := checkPolicy(host, systemConfig, 0); err != nil {
		return fmt.Errorf("system nftables policy cannot safely coexist with Fastploy: %w", err)
	}
	_, err := host.Run(ctx, nft, "-f", combinedFile)
	return err
}

// Uninstall removes the table, its unit and drop-in, and the configuration it changed (the firewall step's uninstall).
// Fastploy's containerd must be stopped first, since the containers' ports lose their protection. The packaged nftables
// configuration comes back only if nobody changed it since; other owners' tables are never touched.
func Uninstall(ctx context.Context, host hostpolicy.Host) error {
	return locked(func() error { return uninstall(ctx, host) })
}

func uninstall(ctx context.Context, host hostpolicy.Host) error {
	_, _ = host.Run(ctx, "systemctl", "disable", "--now", unitName)
	if _, err := host.Run(ctx, nft, "destroy", "table", "inet", "fastploy"); err != nil {
		return err
	}
	if err := restoreConfig(host); err != nil {
		return err
	}
	// Every process's leftover rendering, and the lock, which this process holds to the end.
	leftovers, err := host.Glob(tableFile + ".next.*")
	if err != nil {
		return err
	}
	paths := append([]string{unitFile, nftablesDropIn, savedConfig, managedHash, combinedFile, tableFile, liveFile,
		stateFile, damagedFile, lockFile}, leftovers...)
	for _, path := range paths {
		if err := host.Remove(path); err != nil {
			return err
		}
	}
	// Only a directory Fastploy's drop-in was alone in goes.
	_, _ = host.Run(ctx, "rmdir", "--ignore-fail-on-non-empty", filepath.Dir(nftablesDropIn))
	_, err = host.Run(ctx, "systemctl", "daemon-reload")
	return err
}

func restoreConfig(host hostpolicy.Host) error {
	saved, err := host.ReadFile(savedConfig)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	written, err := host.ReadFile(managedHash)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	current, err := host.ReadFile(systemConfig)
	if err != nil || sha256Hex(current) != strings.TrimSpace(string(written)) {
		return nil
	}
	return host.WriteFile(systemConfig, saved, 0o644)
}
