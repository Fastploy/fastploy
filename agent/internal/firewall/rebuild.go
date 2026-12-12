package firewall

import (
	"context"
	"encoding/json"
	"errors"
	"io/fs"
	"log/slog"
	"net/netip"

	"github.com/fastploy/fastploy/agent/internal/hostpolicy"
	"github.com/fastploy/fastploy/agent/internal/hostsecurity"
	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	"github.com/fastploy/fastploy/agent/internal/statefile"
)

const (
	// StatePath is the state's file.
	StatePath = stateFile
	// damagedFile is the state that could not be read, set aside for a person to look at.
	damagedFile = stateFile + ".damaged"
	// rebuiltRevision is the revision of the lockdown the Agent builds itself, which the control plane never sends.
	rebuiltRevision = "rebuilt"
	// MeshStateFile is the mesh document this Server applied (mesh.State), which names its container network too.
	MeshStateFile = "/var/lib/fastploy/mesh/state.json"
	// meshPort is wg0's, whose packets WireGuard itself refuses from anyone but a peer.
	meshPort = 51820
)

// rebuilt is the state of a Server that lost its own, from what the Server still knows: a lockdown that opens only
// OpenSSH and wg0, and the mesh document's network. What the lost one opened stays closed until the control plane
// sends it again, web traffic included, so it opens nothing a fence, a blocked visitor or a rule's source closed. The
// Agent's own session is an outbound connection, which no lockdown touches.
func rebuilt(ctx context.Context, host hostpolicy.Host) State {
	rules := []hostpolicy.Rule{{Protocol: "udp", PortStart: meshPort, PortEnd: meshPort}}
	for _, port := range hostsecurity.SSHPorts(ctx, host) {
		rules = append(rules, hostpolicy.Rule{Protocol: "tcp", PortStart: port, PortEnd: port})
	}
	return State{Network: meshNetwork(host), Security: &hostpolicy.Desired{Revision: rebuiltRevision,
		Lockdown: hostpolicy.LockdownStandard, Rules: rules}}
}

func meshNetwork(host hostpolicy.Host) Network {
	var applied struct {
		Document v1.MeshConfig `json:"document"`
	}
	content, err := host.ReadFile(MeshStateFile)
	if err != nil || json.Unmarshal(content, &applied) != nil {
		return Network{}
	}
	network := NetworkOfMesh(applied.Document.Self)
	if network.Validate() != nil {
		return Network{}
	}
	return network
}

// NetworkOfMesh is what the mesh document says of this Server's container network.
func NetworkOfMesh(self v1.MeshSelf) Network {
	network := Network{Forward: self.Forward}
	if prefix, err := netip.ParsePrefix(self.Address); err == nil {
		network.Address = prefix.Addr().String()
	}
	if self.ContainerSubnet != nil {
		network.ContainerSubnet = *self.ContainerSubnet
	}
	return network
}

// usableState is the Server's state, rebuilt and kept when the file is damaged. Callers hold the lock.
func usableState(ctx context.Context, host hostpolicy.Host) (State, bool, error) {
	state, installed, err := readState(host)
	if errors.Is(err, statefile.ErrDamaged) {
		slog.Error("the firewall's state is damaged: every port but SSH and the mesh's is closed until Fastploy sends "+
			"the rules again", "error", err, "kept", damagedFile)
		state, err = rebuildState(ctx, host)
		return state, err == nil, err
	}
	return state, installed, err
}

// rebuildState sets the damaged state aside and keeps the rebuilt one in its place.
func rebuildState(ctx context.Context, host hostpolicy.Host) (State, error) {
	damaged, err := host.ReadFile(stateFile)
	if err == nil {
		err = host.WriteFile(damagedFile, damaged, 0o600)
	}
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return State{}, err
	}
	state := rebuilt(ctx, host)
	encoded, err := json.Marshal(state)
	if err != nil {
		return State{}, err
	}
	return state, host.WriteFile(stateFile, encoded, 0o600)
}

// Lost says whether the Server lost the security state the control plane sent: the file is damaged, or holds what the
// Agent rebuilt.
func Lost(host hostpolicy.Host) bool {
	state, _, err := readState(host)
	return errors.Is(err, statefile.ErrDamaged) || state.Security != nil && state.Security.Revision == rebuiltRevision
}
