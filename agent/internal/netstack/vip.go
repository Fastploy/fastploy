package netstack

import (
	"fmt"
	"net/netip"
	"slices"
	"strings"

	"github.com/fastploy/fastploy/agent/internal/firewall"
	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

const (
	// PrivateRange holds every private address of a Compute, beside the containers' 10.42.0.0/16.
	PrivateRange = "10.43.0.0/16"
	// vipTable is the Agent's nftables table of private addresses, apart from the firewall's inet fastploy, which
	// replaces its own table whole on every change.
	vipTable = "ip fastploy_vip"
)

// RenderVIPs is the private addresses' table for the document, as a file `nft -f` loads in one transaction: the table
// is deleted and declared again, so it is replaced at once or not at all. A packet to a private address, from a
// container (prerouting) or from a process on the Server (output), jumps through the addresses map to its address's
// chain, which picks one endpoint at random and translates the destination to it, keeping the port: an App's every
// port is reachable at its private address. Connection tracking keeps that choice for the connection's life, so a
// new table leaves established connections where they are. A container that may reach itself is marked with
// firewall.HairpinMark, so its packet takes fp0's address as its source and the reply comes back through the host;
// only this Server's endpoints can be the sender. A private address without endpoints, or no private address at all,
// is refused at once rather than routed to the internet.
func RenderVIPs(document v1.NetConfig, subnet netip.Prefix) string {
	var out strings.Builder
	fmt.Fprintf(&out, `# Managed by Fastploy's Agent from its network document; loaded whole with nft -f.
table %[1]s {}
delete table %[1]s
table %[1]s {
`, vipTable)
	addresses := sortedAddresses(document)
	var elements []string
	var chains strings.Builder
	for _, address := range addresses {
		endpoints := sortedEndpoints(address.Endpoints)
		if len(endpoints) == 0 {
			continue
		}
		name := chainName(address.Address)
		elements = append(elements, fmt.Sprintf("%s : goto %s", address.Address, name))
		picks := make([]string, len(endpoints))
		for index := range endpoints {
			picks[index] = fmt.Sprintf("%d : goto %s_%d", index, name, index)
		}
		fmt.Fprintf(&chains, "\tchain %s {\n\t\tnumgen random mod %d vmap { %s }\n\t}\n", name, len(endpoints),
			strings.Join(picks, ", "))
		for index, endpoint := range endpoints {
			fmt.Fprintf(&chains, "\tchain %s_%d {\n", name, index)
			if subnet.IsValid() && subnet.Contains(endpoint) {
				fmt.Fprintf(&chains, "\t\tip saddr %s meta mark set meta mark | 0x%08x\n", endpoint, firewall.HairpinMark)
			}
			fmt.Fprintf(&chains, "\t\tdnat to %s\n\t}\n", endpoint)
		}
	}
	out.WriteString("\tmap addresses {\n\t\ttype ipv4_addr : verdict\n")
	if len(elements) > 0 {
		fmt.Fprintf(&out, "\t\telements = { %s }\n", strings.Join(elements, ", "))
	}
	fmt.Fprintf(&out, `	}
	chain prerouting {
		type nat hook prerouting priority dstnat; policy accept;
		ip daddr %[1]s ip daddr vmap @addresses
	}
	chain output {
		type nat hook output priority dstnat; policy accept;
		ip daddr %[1]s ip daddr vmap @addresses
	}
	chain refuse_forward {
		type filter hook forward priority -5; policy accept;
		ip daddr %[1]s meta l4proto tcp reject with tcp reset
		ip daddr %[1]s reject
	}
	chain refuse_output {
		type filter hook output priority 0; policy accept;
		ip daddr %[1]s meta l4proto tcp reject with tcp reset
		ip daddr %[1]s reject
	}
`, PrivateRange)
	out.WriteString(chains.String())
	out.WriteString("}\n")
	return out.String()
}

// RemoveVIPs deletes the table, as uninstall does.
const RemoveVIPs = "table " + vipTable + " {}\ndelete table " + vipTable + "\n"

// chainName is an address's chain: a_ and its four numbers.
func chainName(address string) string {
	return "a_" + strings.ReplaceAll(address, ".", "_")
}

func sortedAddresses(document v1.NetConfig) []v1.PrivateAddress {
	addresses := slices.Clone(document.Addresses)
	slices.SortFunc(addresses, func(a, b v1.PrivateAddress) int {
		return netip.MustParseAddr(a.Address).Compare(netip.MustParseAddr(b.Address))
	})
	return addresses
}

func sortedEndpoints(endpoints []string) []netip.Addr {
	out := make([]netip.Addr, 0, len(endpoints))
	for _, endpoint := range endpoints {
		out = append(out, netip.MustParseAddr(endpoint))
	}
	slices.SortFunc(out, netip.Addr.Compare)
	return slices.Compact(out)
}

// Gone are the endpoints the before document had and the after one has in none of its addresses: UDP flows translated
// to them, through a private address or a public port, are forgotten, so the next datagram picks a live endpoint.
func Gone(before, after v1.NetConfig) []netip.Addr {
	kept := map[string]bool{}
	for _, address := range after.Addresses {
		for _, endpoint := range address.Endpoints {
			kept[endpoint] = true
		}
	}
	var gone []netip.Addr
	for _, address := range before.Addresses {
		for _, endpoint := range address.Endpoints {
			if !kept[endpoint] {
				gone = append(gone, netip.MustParseAddr(endpoint))
			}
		}
	}
	slices.SortFunc(gone, netip.Addr.Compare)
	return slices.Compact(gone)
}
