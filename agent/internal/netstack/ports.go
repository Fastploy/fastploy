package netstack

import (
	"cmp"
	"fmt"
	"net/netip"
	"slices"
	"strings"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

const (
	// portsTable is the Agent's nftables table of public TCP and UDP ports, loaded in the same transaction as the
	// private addresses' and the Traffic rules' tables.
	portsTable = "ip fastploy_ports"
	// PortMark is the mark a public port's destination NAT sets on a packet that need not keep the visitor's address:
	// leaving over wg0 for another Server's Replica, it takes this Server's gateway address as its source, which every
	// Server (and a hub, between two Servers' subnets) routes back here over wg0, so the reply is translated back
	// here. It is apart from firewall.HairpinMark (0x4000) and Tailscale's 0xff0000 bits.
	PortMark = 0x8000
)

// reservedPorts are Fastploy's own numbers, which no App publishes: SSH, the resolver, web
// traffic, WireGuard and the shared public database ports.
var reservedPorts = []int{22, 53, 80, 443, 5432, 6379, 6543, 27017, 51820}

// RenderPorts is the public ports' table for the document, as a file `nft -f` loads in one
// transaction: the table is deleted and declared again. A new connection to one of the Server's own addresses on a
// public port jumps through its protocol's map to the port's chain, which picks one endpoint at random and translates
// the destination to it and the App's port. A port that keeps the client's address picks only this Server's endpoints
// (those in subnet), so the Replica sees the visitor and replies through this Server; any other port picks any
// endpoint and marks the packet, which postrouting gives the Server's gateway address as its source when it leaves
// over wg0 (its mesh address before the Server has a subnet). A port without an endpoint to pick is left out, so the
// Server answers it as a closed port.
func RenderPorts(document v1.NetConfig, subnet netip.Prefix) string {
	endpointsOf := map[string][]netip.Addr{}
	for _, address := range document.Addresses {
		endpointsOf[address.Address] = sortedEndpoints(address.Endpoints)
	}
	var out, chains strings.Builder
	fmt.Fprintf(&out, `# Managed by Fastploy's Agent from its network document; loaded whole with nft -f.
table %[1]s {}
delete table %[1]s
table %[1]s {
`, portsTable)
	elements := map[string][]string{"tcp": {}, "udp": {}}
	for _, port := range sortedPorts(document.Ports) {
		endpoints := endpointsOf[port.Address]
		if port.KeepClientAddress {
			endpoints = slices.DeleteFunc(slices.Clone(endpoints), func(endpoint netip.Addr) bool {
				return !subnet.IsValid() || !subnet.Contains(endpoint)
			})
		}
		if len(endpoints) == 0 {
			continue
		}
		protocol := strings.ToLower(port.Protocol)
		name := fmt.Sprintf("%s_%d", protocol, port.Port)
		elements[protocol] = append(elements[protocol], fmt.Sprintf("%d : goto %s", port.Port, name))
		picks := make([]string, len(endpoints))
		for index := range endpoints {
			picks[index] = fmt.Sprintf("%d : goto %s_%d", index, name, index)
		}
		fmt.Fprintf(&chains, "\tchain %s {\n\t\tnumgen random mod %d vmap { %s }\n\t}\n", name, len(endpoints),
			strings.Join(picks, ", "))
		for index, endpoint := range endpoints {
			fmt.Fprintf(&chains, "\tchain %s_%d {\n", name, index)
			if !port.KeepClientAddress {
				fmt.Fprintf(&chains, "\t\tmeta mark set meta mark | 0x%08x\n", PortMark)
			}
			// nft takes a port in the translation only after a match on the protocol.
			fmt.Fprintf(&chains, "\t\tmeta l4proto %s dnat to %s:%d\n\t}\n", protocol, endpoint, port.Target)
		}
	}
	for _, protocol := range []string{"tcp", "udp"} {
		fmt.Fprintf(&out, "\tmap %s_ports {\n\t\ttype inet_service : verdict\n", protocol)
		if len(elements[protocol]) > 0 {
			fmt.Fprintf(&out, "\t\telements = { %s }\n", strings.Join(elements[protocol], ", "))
		}
		out.WriteString("\t}\n")
	}
	source := "masquerade"
	if subnet.IsValid() {
		source = "snat ip to " + Gateway(subnet).String()
	}
	fmt.Fprintf(&out, `	chain prerouting {
		type nat hook prerouting priority dstnat; policy accept;
		fib daddr type local tcp dport vmap @tcp_ports
		fib daddr type local udp dport vmap @udp_ports
	}
	chain postrouting {
		type nat hook postrouting priority srcnat; policy accept;
		oifname "wg0" meta mark & 0x%08[1]x == 0x%08[1]x %[2]s
	}
`, PortMark, source)
	out.WriteString(chains.String())
	out.WriteString("}\n")
	return out.String()
}

// RemovePorts deletes the table, as uninstall does.
const RemovePorts = "table " + portsTable + " {}\ndelete table " + portsTable + "\n"

func sortedPorts(ports []v1.PublicPort) []v1.PublicPort {
	sorted := slices.Clone(ports)
	slices.SortFunc(sorted, func(a, b v1.PublicPort) int {
		return cmp.Or(cmp.Compare(a.Port, b.Port), cmp.Compare(a.Protocol, b.Protocol))
	})
	return sorted
}

// validatePorts refuses a public port outside 1024 to 65535 or one of Fastploy's own, a protocol but TCP or UDP, a
// number given twice for one protocol, a private address the document does not hold, and an App port outside 1 to
// 65535.
func validatePorts(document v1.NetConfig) error {
	addresses := map[string]bool{}
	for _, address := range document.Addresses {
		addresses[address.Address] = true
	}
	seen := map[string]bool{}
	for _, port := range document.Ports {
		if port.Port < 1024 || port.Port > 65535 || slices.Contains(reservedPorts, port.Port) {
			return fmt.Errorf("the public port %d is not one an App may publish", port.Port)
		}
		if port.Protocol != "TCP" && port.Protocol != "UDP" {
			return fmt.Errorf("the public port %d's protocol %q is neither TCP nor UDP", port.Port, port.Protocol)
		}
		key := fmt.Sprintf("%d/%s", port.Port, port.Protocol)
		if seen[key] {
			return fmt.Errorf("the public port %s is given twice", key)
		}
		seen[key] = true
		if !addresses[port.Address] {
			return fmt.Errorf("the public port %s leads to %q, which is no private address of the document", key,
				port.Address)
		}
		if port.Target < 1 || port.Target > 65535 {
			return fmt.Errorf("the public port %s leads to the port %d, which is not one", key, port.Target)
		}
	}
	return nil
}
