package install

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"strings"

	"github.com/fastploy/fastploy/agent/internal/facts"
	"github.com/fastploy/fastploy/agent/internal/mesh"
	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	"github.com/fastploy/fastploy/agent/internal/statefile"
)

const (
	meshUnit  = "fastploy-mesh.service"
	factsPath = "/v1/reports/facts"
)

// Mesh is install step 7's wg0 (agent/internal/mesh): where its key and document live, and how wg0 is deleted.
type Mesh struct {
	Paths mesh.Paths
	Link  mesh.Link
}

func (r *installation) meshUnitPath() string {
	return strings.TrimSuffix(r.Paths.Unit, agentUnit) + meshUnit
}

// meshUnitContent is fastploy-mesh.service: `boot mesh` brings wg0 up from the document on disk after the firewall
// and before the runtime's containerd and the Agent, with the control plane unreachable. Neither waits for it once it
// failed, and systemd tries again until wg0 is up.
func (r *installation) meshUnitContent() string {
	return `[Unit]
Description=Fastploy mesh (wg0)
Wants=network-online.target
After=network-online.target fastploy-firewall.service
Before=fastploy-containerd.service fastploy-agent.service
[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=` + r.Paths.Binary + ` boot mesh
Restart=on-failure
RestartSec=10
[Install]
WantedBy=multi-user.target
`
}

// Step 7. wg0's key, its unit as written, enabled and active, wg0 present, and a mesh document applied.
func (r *installation) meshUp(ctx context.Context) (bool, error) {
	if _, err := mesh.LoadKey(r.Mesh.Paths); err != nil {
		return false, nil
	}
	if current, err := r.Host.ReadFile(r.meshUnitPath()); err != nil || string(current) != r.meshUnitContent() {
		return false, nil
	}
	for _, check := range [][]string{{"systemctl", "is-enabled", meshUnit}, {"systemctl", "is-active", meshUnit},
		{"ip", "link", "show", "dev", mesh.Interface}} {
		if _, err := r.Host.Run(ctx, check[0], check[1:]...); err != nil {
			return false, nil
		}
	}
	state, err := mesh.LoadState(r.Mesh.Paths)
	if errors.Is(err, statefile.ErrDamaged) {
		return false, nil
	}
	return state != nil, err
}

// bringUpMesh makes wg0's key (replacing only a damaged one), writes and starts the unit, which brings wg0 up from the
// document on disk, tells the control plane wg0's public key in a facts report, and waits for the Agent to apply the
// mesh document the control plane then plans. Repair runs it again: the key and a document applied stay as they are.
func (r *installation) bringUpMesh(ctx context.Context) (Result, error) {
	if _, err := mesh.LoadOrCreateKey(r.Mesh.Paths); err != nil {
		return Result{}, fmt.Errorf("wg0's key: %w", err)
	}
	commands := [][]string{{"systemctl", "enable", meshUnit}, {"systemctl", "restart", meshUnit}}
	if current, err := r.Host.ReadFile(r.meshUnitPath()); err != nil || string(current) != r.meshUnitContent() {
		if err := r.Host.WriteFile(r.meshUnitPath(), []byte(r.meshUnitContent()), 0o644); err != nil {
			return Result{}, err
		}
		commands = append([][]string{{"systemctl", "daemon-reload"}}, commands...)
	}
	for _, command := range commands {
		if _, err := r.Host.Run(ctx, command[0], command[1:]...); err != nil {
			return Result{}, err
		}
	}
	if err := r.reportFacts(ctx); err != nil {
		return Result{}, fmt.Errorf("wg0's key was not sent to Fastploy: %w", err)
	}
	state, err := r.waitForMesh(ctx)
	if err != nil {
		return Result{}, err
	}
	peers := 0
	for _, peer := range state.Document.Peers {
		if peer.Path == mesh.PathLAN || peer.Path == mesh.PathDirect {
			peers++
		}
	}
	return Result{Detail: fmt.Sprintf("wg0 is up as %s with %d direct peers.", state.Document.Self.Address, peers)}, nil
}

// reportFacts sends the Server's facts, wg0's public key among them (POST /v1/reports/facts): the control plane plans
// the mesh once it knows the key.
func (r *installation) reportFacts(ctx context.Context) error {
	collected, err := facts.Collect(ctx, r.Facts)
	if err != nil {
		return err
	}
	if collected.Mesh == nil {
		return errors.New("wg0 has no key")
	}
	body, err := v1.Encode(v1.FactsReport(collected))
	if err != nil {
		return err
	}
	_, err = r.reporter.client.SignedPost(ctx, r.reporter.id, r.reporter.server, factsPath, body)
	return err
}

// waitForMesh waits until the Agent applied a mesh document, for as long as step 8 waits for the Server bundle: the
// Agent runs its work one item at a time, and the bundle's download, sent when the session opened, may hold the
// document back on a slow link. A damaged document counts as none: the Agent asks for it again.
func (r *installation) waitForMesh(ctx context.Context) (*mesh.State, error) {
	timeout := max(r.SessionTimeout, r.Runtime.BundleTimeout)
	deadline := r.Clock.Now().Add(timeout)
	for {
		state, err := mesh.LoadState(r.Mesh.Paths)
		if err != nil && !errors.Is(err, statefile.ErrDamaged) || state != nil {
			return state, err
		}
		if r.Clock.Now().After(deadline) {
			return nil, fmt.Errorf("the Agent applied no mesh document within %s; its last messages:\n%s",
				timeout, r.agentMessages(ctx))
		}
		if err := wait(ctx, r.Clock, r.SessionPoll); err != nil {
			return nil, err
		}
	}
}

// removeMesh stops and removes the unit, deletes wg0, and removes the mesh's key and document.
func (r *installation) removeMesh(ctx context.Context) error {
	_, _ = r.Host.Run(ctx, "systemctl", "disable", "--now", meshUnit)
	var failures []error
	if err := r.Host.Remove(r.meshUnitPath()); err != nil && !errors.Is(err, fs.ErrNotExist) {
		failures = append(failures, err)
	}
	_, err := r.Host.Run(ctx, "systemctl", "daemon-reload")
	failures = append(failures, err, r.Mesh.Link.Remove(ctx, mesh.Interface))
	_, err = r.Host.Run(ctx, "rm", "-rf", "--one-file-system", r.Mesh.Paths.Directory)
	return errors.Join(append(failures, err)...)
}
