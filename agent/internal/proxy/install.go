// Package proxy runs fastploy-proxy, the ingress of every Server: install step 10 writes its
// unit, the Agent installs its binary from the Server bundle and upgrades it in place, keeps the proxy document the
// control plane sends, opens its certificates' keys, and hands fastploy-proxy the document over its control socket.
package proxy

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io/fs"
	"path/filepath"

	"github.com/fastploy/fastploy/agent/internal/hostpolicy"
)

// Unit is fastploy-proxy's systemd unit.
const Unit = "fastploy-proxy.service"

// Paths are where fastploy-proxy and what the Agent keeps for it live.
type Paths struct {
	// Binary is fastploy-proxy itself, from the Server bundle; the unit starts only once it is there.
	Binary string
	Unit   string
	// Desired is the last proxy document the Agent accepted, its keys still sealed.
	Desired string
	// Certificates is where the Agent writes the opened certificates, on a tmpfs, for the proxy to read.
	Certificates string
	// Control is the proxy's control socket, State its own saved document and Metrics its localhost listener.
	Control string
	State   string
	Metrics string
}

// SystemPaths are the running Server's.
func SystemPaths() Paths {
	return Paths{
		Binary:       "/usr/local/lib/fastploy/bin/fastploy-proxy",
		Unit:         "/etc/systemd/system/" + Unit,
		Desired:      "/var/lib/fastploy/proxy/desired.json",
		Certificates: "/run/fastploy-proxy/certs",
		Control:      "/run/fastploy-proxy/control.sock",
		State:        "/var/lib/fastploy-proxy/proxy.json",
		Metrics:      "127.0.0.1:9180",
	}
}

// unit runs the proxy on every Server as its own unit, so an Agent update or crash never drops a visitor's
// connection. It notifies systemd when ready; a reload re-executes the binary with every listener handed over
// (NotifyAccess=all lets the new process name itself the main process). It keeps root only to bind 80 and 443 and the
// database ports, with every other capability dropped, and writes only its own state and runtime directories.
func (p Paths) unit() string {
	return `[Unit]
Description=Fastploy proxy
Documentation=https://fastploy.com
After=network-online.target fastploy-firewall.service fastploy-mesh.service
Wants=network-online.target
ConditionPathExists=` + p.Binary + `

[Service]
Type=notify
NotifyAccess=all
ExecStart=` + p.Binary + ` -http :80 -https :443 -metrics ` + p.Metrics + ` -control ` + p.Control + ` -state ` + p.State + `
ExecReload=/bin/kill -HUP $MAINPID
Restart=always
RestartSec=2
TimeoutStopSec=60
LimitNOFILE=1048576
StateDirectory=fastploy-proxy
StateDirectoryMode=0700
RuntimeDirectory=fastploy-proxy
RuntimeDirectoryMode=0700
RuntimeDirectoryPreserve=yes
CapabilityBoundingSet=CAP_NET_BIND_SERVICE
AmbientCapabilities=CAP_NET_BIND_SERVICE
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectKernelLogs=yes
ProtectControlGroups=yes
ProtectClock=yes
ProtectHostname=yes
RestrictNamespaces=yes
RestrictRealtime=yes
RestrictSUIDSGID=yes
LockPersonality=yes
MemoryDenyWriteExecute=yes
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX
SystemCallArchitectures=native

[Install]
WantedBy=multi-user.target
`
}

// UnitInstalled reports whether install step 10 wrote the unit as this Agent writes it.
func UnitInstalled(host hostpolicy.Host, paths Paths) (bool, error) {
	current, err := host.ReadFile(paths.Unit)
	if errors.Is(err, fs.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return bytes.Equal(current, []byte(paths.unit())), nil
}

// InstallUnit is install step 10: it writes and enables the unit, which starts once the Agent installed the binary
// from the Server bundle. With the binary already in place, the proxy starts now, and a changed unit restarts it, the
// one change a reload cannot carry.
func InstallUnit(ctx context.Context, host hostpolicy.Host, paths Paths) error {
	installed, err := UnitInstalled(host, paths)
	if err != nil || installed {
		return err
	}
	if err := host.WriteFile(paths.Unit, []byte(paths.unit()), 0o644); err != nil {
		return err
	}
	if _, err := host.Run(ctx, "systemctl", "daemon-reload"); err != nil {
		return err
	}
	if _, err := host.Run(ctx, "systemctl", "enable", Unit); err != nil {
		return err
	}
	if _, err := host.Stat(paths.Binary); err != nil {
		return nil
	}
	_, err = host.Run(ctx, "systemctl", "restart", Unit)
	return err
}

// Uninstall stops the proxy and removes it, its unit, its state and what the Agent kept for it.
func Uninstall(ctx context.Context, host hostpolicy.Host, paths Paths) error {
	var errs []error
	if _, err := host.Stat(paths.Unit); err == nil {
		if _, err := host.Run(ctx, "systemctl", "disable", "--now", Unit); err != nil {
			errs = append(errs, err)
		}
	}
	for _, path := range []string{paths.Unit, paths.Binary, paths.Desired} {
		if err := host.Remove(path); err != nil && !errors.Is(err, fs.ErrNotExist) {
			errs = append(errs, fmt.Errorf("remove %s: %w", path, err))
		}
	}
	// The proxy's saved document, its runtime directory with the opened certificates, and the Agent's directory for it.
	directories := []string{filepath.Dir(paths.State), filepath.Dir(paths.Control), filepath.Dir(paths.Desired)}
	for _, directory := range directories {
		if _, err := host.Run(ctx, "rm", "-rf", "--", directory); err != nil {
			errs = append(errs, err)
		}
	}
	if _, err := host.Run(ctx, "systemctl", "daemon-reload"); err != nil {
		errs = append(errs, err)
	}
	return errors.Join(errs...)
}
