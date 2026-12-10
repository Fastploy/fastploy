package install

import (
	"context"
	"errors"
	"fmt"
	"net/netip"
	"strings"

	"github.com/fastploy/fastploy/agent/internal/hostpolicy"
	"github.com/fastploy/fastploy/agent/internal/netstack"
)

// Network is install step 9: the container network (agent/internal/netstack). No CNI binary is installed: the
// Agent attaches each container itself.
type Network struct {
	// Subnet is the container subnet of the mesh document wg0 runs, invalid before one carries it.
	Subnet func() (netip.Prefix, error)
	// Installed, Ensure and Remove are fp0's, with every container's veth and the private addresses' table on
	// Remove.
	Installed func(netip.Prefix) (bool, error)
	Ensure    func(netip.Prefix) error
	Remove    func() error
	// Docker removes Fastploy's accepts from Docker's firewall.
	Docker func(context.Context)
}

// SystemNetwork is the running Server's.
func SystemNetwork(host hostpolicy.Host) Network {
	stack := netstack.System()
	remove := func() error {
		tables := netstack.RemoveVIPs + netstack.RemovePolicy + netstack.RemovePorts
		return errors.Join(netstack.LoadRuleset("")(context.Background(), tables), stack.Remove())
	}
	return Network{Subnet: stack.Subnet, Installed: stack.Installed, Ensure: stack.Ensure, Remove: remove,
		Docker: netstack.Docker{Run: host.Run}.Remove}
}

// Step 9. fp0 holds the container subnet's first two addresses, from the mesh document step 7 waited for.
func (r *installation) networkUp(context.Context) (bool, error) {
	subnet, err := r.Network.Subnet()
	if err != nil || !subnet.IsValid() {
		return false, err
	}
	return r.Network.Installed(subnet)
}

// bringUpNetwork waits until the Agent applied a mesh document with the Server's container subnet, for as long as
// the session step waits for the session, and gives fp0 its addresses. The mesh's routes into wg0 and the firewall's chains came
// with that document.
func (r *installation) bringUpNetwork(ctx context.Context) (Result, error) {
	deadline := r.Clock.Now().Add(r.SessionTimeout)
	for {
		subnet, err := r.Network.Subnet()
		if err != nil {
			return Result{}, err
		}
		if subnet.IsValid() {
			if err := r.Network.Ensure(subnet); err != nil {
				return Result{}, err
			}
			return Result{Detail: fmt.Sprintf("Containers take their addresses from %s; fp0 holds %s and %s.", subnet,
				netstack.Gateway(subnet), netstack.ProxySource(subnet))}, nil
		}
		if r.Clock.Now().After(deadline) {
			journal, _ := r.Host.Run(ctx, "journalctl", "--unit", agentUnit, "--lines", "5", "--no-pager", "--output", "cat")
			return Result{}, fmt.Errorf("the mesh document names no container subnet after %s; the Agent's last messages:\n%s",
				r.SessionTimeout, strings.TrimSpace(string(journal)))
		}
		if err := wait(ctx, r.Clock, r.SessionPoll); err != nil {
			return Result{}, err
		}
	}
}

// removeNetwork takes Fastploy's accepts out of Docker's firewall and deletes fp0, every container's veth and the
// private addresses' table.
func (r *installation) removeNetwork(ctx context.Context) error {
	r.Network.Docker(ctx)
	return r.Network.Remove()
}
