package mesh

import (
	"time"

	"golang.zx2c4.com/wireguard/wgctrl"

	"github.com/fastploy/fastploy/agent/internal/firewall"
	"github.com/fastploy/fastploy/agent/internal/hostpolicy"
)

// Open is the running Server's mesh. With outsideSandbox, the session's Agent's, it sets the firewall's container
// network and forwarding through firewall.NetworkOutsideSandbox and reads them from the firewall's state; `boot mesh`
// leaves the firewall alone, since the firewall loads its own state at boot. Close releases wgctrl's netlink socket.
func Open(outsideSandbox bool) (mesh *Mesh, closeMesh func() error, err error) {
	client, err := wgctrl.New()
	if err != nil {
		return nil, nil, err
	}
	host := hostpolicy.SystemHost()
	system := System{WireGuard: client, Link: IPLink{Run: host.Run}, Ping: Ping, Now: time.Now}
	if outsideSandbox {
		system.SetNetwork = firewall.NetworkOutsideSandbox
		system.Network = func() (firewall.Network, error) { return firewall.NetworkOf(host) }
	}
	return &Mesh{Paths: SystemPaths(), System: system}, client.Close, nil
}
