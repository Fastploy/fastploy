// Package firewall is a Server's one nftables table, `inet fastploy`, owned by the Agent. It holds the installer's port
// protection and the lockdown, and the fenced profile, the outside probe's NFLOG rule, and the container network's
// chains: anti-spoofing on the containers' veths, masquerade for traffic leaving the Compute, the hairpin's source, a
// hub's forwarding over wg0 and MSS clamping. The Agent renders the whole table from its state
// (/etc/fastploy/firewall.json) to /etc/fastploy/firewall.nft and loads it with `nft -f` in one transaction: every
// change, at install, at boot, for a new security state or for fencing, replaces the table at once or leaves the rules
// that were live. No change restarts a unit.
package firewall

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"net/netip"
	"os"
	"path/filepath"
	"syscall"

	"github.com/fastploy/fastploy/agent/internal/hostpolicy"
	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	"github.com/fastploy/fastploy/agent/internal/statefile"
)

const (
	nft       = "/usr/sbin/nft"
	tableFile = "/etc/fastploy/firewall.nft"
	stateFile = "/etc/fastploy/firewall.json"
	// liveFile is the table as nft lists it right after a load: what the live one is compared with.
	liveFile = "/etc/fastploy/firewall.live"
)

var (
	// candidateFile holds this process's rendering until nft has checked and loaded it, so tableFile is always what
	// is live.
	candidateFile = fmt.Sprintf("%s.next.%d", tableFile, os.Getpid())
	// lockFile serialises every change to the table across the Agent's processes: --apply-security and --fence run
	// as transient units of their own and may run at once.
	lockFile = "/etc/fastploy/firewall.lock"
)

// State is what the table is rendered from. It is kept on the Server, so the table comes back at boot with the
// control plane unreachable.
type State struct {
	// Fenced closes web traffic, the public database ports and the Apps' TCP and UDP ports. Only uninstalling
	// clears it.
	Fenced bool `json:"fenced"`
	// Security is the last security state the control plane sent (security.desired), nil before the first: its
	// lockdown filters what reaches the Server, and its rules publish public ports.
	Security *hostpolicy.Desired `json:"security,omitempty"`
	// Network is what the mesh document says of this Server's container network.
	Network Network `json:"network"`
}

// Network is what the table needs of the mesh document: the Server's wg0 address, where the Compute's registry listens,
// the Server's container subnet, whose first address is the source a hairpin's packets take, and on a hub the pairs
// it forwards over wg0. The mesh sets it whenever its document changes it.
type Network struct {
	// Address is the Server's wg0 address without its prefix length, empty before the first mesh document.
	Address string `json:"address,omitempty"`
	// ContainerSubnet is the Server's /23 of ContainerRange, empty before the control plane allocated it.
	ContainerSubnet string `json:"containerSubnet,omitempty"`
	// Forward is what a hub forwards from wg0 back out of wg0 (the mesh document's self.forward); every other packet
	// that would leave wg0 the way it came is dropped, so no peer uses a Server as a router it was not made.
	Forward []v1.MeshForward `json:"forward,omitempty"`
}

// Validate refuses an address that is not IPv4, a subnet outside ContainerRange, and forwarding that is not between
// IPv4 networks.
func (n Network) Validate() error {
	if n.Address != "" {
		if address, err := netip.ParseAddr(n.Address); err != nil || !address.Is4() {
			return fmt.Errorf("the mesh address %q is not an IPv4 address", n.Address)
		}
	}
	if n.ContainerSubnet != "" {
		subnet, err := ipv4Network(n.ContainerSubnet)
		if err != nil || !containerRange.Contains(subnet.Addr()) || subnet.Bits() < containerRange.Bits() {
			return fmt.Errorf("the container subnet %q is not a network inside %s", n.ContainerSubnet, ContainerRange)
		}
	}
	for _, entry := range n.Forward {
		for _, value := range []string{entry.From, entry.To} {
			if _, err := ipv4Network(value); err != nil {
				return fmt.Errorf("forwarding: %w", err)
			}
		}
	}
	return nil
}

var containerRange = netip.MustParsePrefix(ContainerRange)

func ipv4Network(value string) (netip.Prefix, error) {
	prefix, err := netip.ParsePrefix(value)
	if err != nil || !prefix.Addr().Is4() || prefix != prefix.Masked() {
		return netip.Prefix{}, fmt.Errorf("%q is not an IPv4 network", value)
	}
	return prefix, nil
}

// lockdown is the security state whose `inbound` chain the table holds, nil while no lockdown runs.
func (s State) lockdown() *hostpolicy.Desired {
	if s.Security == nil || s.Security.Lockdown == hostpolicy.LockdownOff {
		return nil
	}
	return s.Security
}

// Boot loads the table from the Server's state. fastploy-firewall.service runs it before the network and Fastploy's
// containerd come up.
func Boot(ctx context.Context, host hostpolicy.Host) error {
	return locked(func() error { return boot(ctx, host) })
}

func boot(ctx context.Context, host hostpolicy.Host) error {
	state, installed, err := usableState(ctx, host)
	if err == nil && !installed {
		// The install writes the state before the unit that runs this, so a Server without one lost it.
		slog.Error("the firewall's state is missing: every port but SSH and the mesh's is closed until Fastploy sends " +
			"the rules again")
		state, err = rebuildState(ctx, host)
	}
	if err != nil {
		return err
	}
	return loadTable(ctx, host, state)
}

// ApplySecurity is the Agent's hostpolicy.Firewall: the lockdown's rules, blocked visitors and the published public
// ports, loaded with the rest of the table. A fenced Server stays fenced.
func ApplySecurity(ctx context.Context, host hostpolicy.Host, desired hostpolicy.Desired) error {
	return change(ctx, host, func(state *State) { state.Security = &desired })
}

// SetNetwork sets the container subnet and the hub's forwarding to the mesh document's, loaded with the rest of the
// table.
func SetNetwork(ctx context.Context, host hostpolicy.Host, network Network) error {
	if err := network.Validate(); err != nil {
		return err
	}
	return change(ctx, host, func(state *State) { state.Network = network })
}

// NetworkOf is the network the table holds now; the zero Network before the firewall is installed.
func NetworkOf(host hostpolicy.Host) (Network, error) {
	state, _, err := readState(host)
	return state.Network, err
}

// Fence switches the table to the fenced profile. It is safe to run again.
func Fence(ctx context.Context, host hostpolicy.Host) error {
	return change(ctx, host, func(state *State) { state.Fenced = true })
}

func change(ctx context.Context, host hostpolicy.Host, update func(*State)) error {
	return locked(func() error {
		state, _, err := usableState(ctx, host)
		if err != nil {
			return err
		}
		update(&state)
		return commit(ctx, host, state)
	})
}

// locked runs fn holding the exclusive lock on lockFile, so no other process reads the state while fn changes it.
func locked(fn func() error) error {
	if err := os.MkdirAll(filepath.Dir(lockFile), 0o755); err != nil {
		return err
	}
	file, err := os.OpenFile(lockFile, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return err
	}
	defer file.Close()
	if err := syscall.Flock(int(file.Fd()), syscall.LOCK_EX); err != nil {
		return fmt.Errorf("the firewall's lock: %w", err)
	}
	defer func() { _ = syscall.Flock(int(file.Fd()), syscall.LOCK_UN) }()
	return fn()
}

// commit keeps state, then loads its table. Kept first, a crash between the two boots the new state, so a fence is
// never lost; a table nft refuses or does not load puts the previous state back. liveFile goes before either, so
// rules that do not match the state never count as checked.
func commit(ctx context.Context, host hostpolicy.Host, state State) error {
	previous, err := host.ReadFile(stateFile)
	existed := err == nil
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	encoded, err := json.Marshal(state)
	if err != nil {
		return err
	}
	if err := host.Remove(liveFile); err != nil {
		return err
	}
	if err := host.WriteFile(stateFile, encoded, 0o600); err != nil {
		return err
	}
	if err := loadTable(ctx, host, state); err != nil {
		if existed {
			_ = host.WriteFile(stateFile, previous, 0o600)
		} else {
			_ = host.Remove(stateFile)
		}
		return err
	}
	return nil
}

// loadTable renders state, has nft check it and loads it in one transaction, and only then keeps the rendering: a
// table nft refuses changes nothing, and a reload of nftables.service (which includes tableFile) loads what is live.
// It ends by listing the live table, which proves the rules are there and is what intact compares with.
func loadTable(ctx context.Context, host hostpolicy.Host, state State) error {
	rendered := []byte(Render(state))
	if err := host.WriteFile(candidateFile, rendered, 0o600); err != nil {
		return err
	}
	defer func() { _ = host.Remove(candidateFile) }()
	if _, err := host.Run(ctx, nft, "-c", "-f", candidateFile); err != nil {
		return fmt.Errorf("the firewall table was refused: %w", err)
	}
	if _, err := host.Run(ctx, nft, "-f", candidateFile); err != nil {
		return fmt.Errorf("the firewall table was not loaded: %w", err)
	}
	if err := host.WriteFile(tableFile, rendered, 0o600); err != nil {
		return err
	}
	live, err := list(ctx, host)
	if err != nil {
		return err
	}
	return host.WriteFile(liveFile, live, 0o600)
}

// readState is the Server's state, and false before the install's firewall step. One it would not have written is
// statefile.ErrDamaged.
func readState(host hostpolicy.Host) (State, bool, error) {
	content, err := host.ReadFile(stateFile)
	if errors.Is(err, fs.ErrNotExist) {
		return State{}, false, nil
	}
	if err != nil {
		return State{}, false, err
	}
	var state State
	if err := json.Unmarshal(content, &state); err != nil {
		return State{}, false, statefile.Damaged(stateFile, err)
	}
	if state.Security != nil {
		if err := state.Security.Validate(); err != nil {
			return State{}, false, statefile.Damaged(stateFile, err)
		}
	}
	if err := state.Network.Validate(); err != nil {
		return State{}, false, statefile.Damaged(stateFile, err)
	}
	return state, true, nil
}
