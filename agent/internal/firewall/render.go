package firewall

import (
	"fmt"
	"net/netip"
	"strings"

	"github.com/fastploy/fastploy/agent/internal/hostpolicy"
	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

const (
	table = "inet fastploy"
	// ContainerRange is the Compute's container network: every Server's container subnet is allocated in it,
	// so the container subnet set holds the whole range. The preflight refuses a Server whose networks overlap it.
	ContainerRange = "10.42.0.0/16"
	// containerInterfaces match the host ends of the containers' routed veths, which the Agent's container network
	// names fpc<id>. A packet from the internet never arrives on one.
	containerInterfaces = "fpc*"
	// probeMagic is the outside probe's datagram's first 8 bytes, "FPPROBE1", and probeLogGroup the NFLOG
	// group the Agent reads it from.
	probeMagic    = "0x465050524f424531"
	probeLogGroup = 5182
	// HairpinMark is the mark a destination NAT rule sets on a packet that may go back to the container that sent it, a
	// container reaching itself through a virtual address: postrouting gives it the Server's first container
	// address (fp0's) as its source, so the container's reply comes back through the host and is translated back.
	HairpinMark = 0x4000
)

// trusted interfaces never carry the internet: loopback, the mesh and Tailscale. Containers are trusted by
// containerAccept and lockdownContainerAccept instead, on their own veths and from the container subnet set only.
var trusted = []string{"lo", "wg0", "tailscale0"}

// containerAccept trusts what this Server's containers send: from the container subnet set, on a container's veth.
const containerAccept = fromContainers + `accept`

// lockdownContainerAccept trusts them in the lockdown only to the Server's own address in the container network, where
// its resolver listens, and to the Compute's registry on the Server's wg0 address (registryAccept). To any other
// address of the Server they are visitors: an App reaches the ports the lockdown opens, such as a public App's, and no
// closed one.
const lockdownContainerAccept = fromContainers + `ip daddr @container_subnets accept`

// registryPort is where the Compute's registry listens on its Server's wg0 address (registry.Port).
const registryPort = 5000

// registryAccept lets a build on the registry's own Server push to it: its packets reach the local wg0 address from a
// container's veth, where a build on another Server's arrive on wg0. Which containers may is the policy table's.
func registryAccept(address string) []string {
	if address == "" {
		return nil
	}
	return []string{fmt.Sprintf("%sip daddr %s tcp dport %d accept", fromContainers, address, registryPort)}
}

const fromContainers = `iifname "` + containerInterfaces + `" ip saddr @container_subnets `

// fencedTCP are the public ports a fenced Server closes besides the Apps' TCP and UDP ports (fencedForward): web
// traffic and the shared public database ports (src/shared/model/public-database.model.ts); UDP 443 is HTTP/3.
const fencedTCP = "80, 443, 5432, 6379, 6543, 27017"

// optionalChains and blockingSets exist only in some profiles. Each load deletes them first, so a table never keeps a
// chain its state no longer has (`flush table` empties chains but keeps them, and their hooks).
var (
	optionalChains = []string{"inbound", "blocks"}
	blockingSets   = []string{"set exempt4", "set exempt6", "set blocked4", "set blocked6", "map countries4", "map countries6"}
)

// Render is the whole table for state, as a file `nft -f` loads in one transaction: it creates the table if it is
// missing, empties it, and declares everything again, so the table is replaced at once or not at all. Named counters
// and the sets it refills are kept, so drops counted since the last security report survive a change.
func Render(state State) string {
	var out strings.Builder
	out.WriteString(`# Managed by Fastploy's Agent, which renders it from /etc/fastploy/firewall.json and loads it whole with nft -f.
# Change the rules on the Compute's Security tab.
table inet fastploy {}
flush table inet fastploy
`)
	for _, chain := range optionalChains {
		fmt.Fprintf(&out, "destroy chain %s %s\n", table, chain)
	}
	security := state.lockdown()
	if security == nil || security.Blocking == nil {
		for _, set := range blockingSets {
			kind, name, _ := strings.Cut(set, " ")
			fmt.Fprintf(&out, "destroy %s %s %s\n", kind, table, name)
		}
	}
	out.WriteString(renderContainerSubnets())
	out.WriteString(renderForward(state.Network.Forward))
	sets, chains := "", ""
	if security != nil {
		sets, chains = hostpolicy.AccessChains(table, trusted,
			append([]string{lockdownContainerAccept}, registryAccept(state.Network.Address)...), *security)
	}
	out.WriteString(sets)
	fmt.Fprintf(&out, "table %s {\n%s%s%s%s%s%s}\n", table, protectHost(), protectContainers, protectPorts(state.Fenced),
		renderForwardChain(state.Fenced), containerNAT(state.Network.ContainerSubnet), chains)
	return out.String()
}

// protectContainers drops what a container sends from any address but its own: each container's address is routed to
// its veth only, so a packet whose source the routing table does not send back out of the interface it came in on is
// spoofed. It runs at prerouting -300, before connection tracking, so a spoofed packet makes no connection. Containers
// have no IPv6.
const protectContainers = `	chain protect_containers {
		type filter hook prerouting priority -300; policy accept;
		iifname "` + containerInterfaces + `" meta nfproto ipv6 counter drop
		iifname "` + containerInterfaces + `" fib saddr . iif oif missing counter drop
	}
`

// renderForwardChain is what the Server forwards. TCP connections are clamped to the route's MTU, so wg0's and the
// veths' 1,280 bytes hold on any underlay of 1,340 bytes or more without fragments. The mesh carries traffic between
// two other Servers only on a hub, for the pairs its mesh document names (hub_forward). Containers are reached from
// outside the Server only over wg0, or through a destination NAT rule (an App's TCP or UDP port, which the Agent's
// `ip fastploy_ports` table translates), and never from Docker's bridges. A fenced Server forwards none of its public
// ports' traffic: a translated packet that arrived on neither wg0 nor a container's veth came to one, whether its
// Replica is local or across wg0, and the connections already open are cut too.
func renderForwardChain(fenced bool) string {
	var out strings.Builder
	out.WriteString(`	chain forward {
		type filter hook forward priority -10; policy accept;
		tcp flags syn / syn,rst tcp option maxseg size set rt mtu
`)
	if fenced {
		out.WriteString(`		iifname != "wg0" iifname != "` + containerInterfaces + `" ct status & dnat == dnat counter drop
`)
	}
	out.WriteString(`		iifname "wg0" oifname "wg0" ip saddr . ip daddr @hub_forward accept
		iifname "wg0" oifname "wg0" counter drop
		iifname { "docker0", "br-*" } oifname "` + containerInterfaces + `" counter drop
		oifname "` + containerInterfaces + `" iifname != "wg0" iifname != "` + containerInterfaces + `" ct state new ct status & dnat == 0 counter drop
	}
`)
	return out.String()
}

// containerNAT masquerades containers only when their traffic leaves the Compute: to another Server's containers or
// over wg0 they keep their own address. Source ports are kept (no random or fully-random). A hairpin's packet takes
// the Server's first container address once the Server has a subnet.
func containerNAT(subnet string) string {
	var out strings.Builder
	out.WriteString(`	chain container_nat {
		type nat hook postrouting priority srcnat; policy accept;
`)
	if prefix, err := netip.ParsePrefix(subnet); err == nil {
		fmt.Fprintf(&out, "\t\tmeta mark & 0x%08x == 0x%08x snat ip to %s\n", HairpinMark, HairpinMark, prefix.Addr().Next())
	}
	fmt.Fprintf(&out, "\t\tip saddr %[1]s ip daddr != %[1]s oifname != \"wg0\" masquerade\n\t}\n", ContainerRange)
	return out.String()
}

// renderForward declares and refills hub_forward, the source and destination networks a hub forwards over wg0.
func renderForward(forward []v1.MeshForward) string {
	var out strings.Builder
	fmt.Fprintf(&out, "table %[1]s {\n\tset hub_forward { type ipv4_addr . ipv4_addr; flags interval; }\n}\nflush set %[1]s hub_forward\n", table)
	if len(forward) > 0 {
		elements := make([]string, len(forward))
		for index, entry := range forward {
			elements[index] = entry.From + " . " + entry.To
		}
		fmt.Fprintf(&out, "add element %s hub_forward { %s }\n", table, strings.Join(elements, ", "))
	}
	return out.String()
}

// protectHost takes the outside probe's datagram before WireGuard sees it, at prerouting -310, before
// connection tracking: up to 10 a minute from each sender are logged to the Agent, every other one is dropped unlogged.
func protectHost() string {
	var out strings.Builder
	out.WriteString(`	set probes4 { type ipv4_addr; size 65536; flags dynamic,timeout; timeout 1m; }
	set probes6 { type ipv6_addr; size 65536; flags dynamic,timeout; timeout 1m; }
	chain protect_host {
		type filter hook prerouting priority -310; policy accept;
`)
	probe := "udp dport 51820 @th,64,64 " + probeMagic
	for _, family := range [][2]string{{"4", "ip"}, {"6", "ip6"}} {
		fmt.Fprintf(&out, "\t\t%s update @probes%s { %s saddr limit rate 10/minute } log group %d drop\n", probe, family[0],
			family[1], probeLogGroup)
	}
	fmt.Fprintf(&out, "\t\t%s drop\n\t}\n", probe)
	return out.String()
}

// trustedAccepts start the port chain: the mesh, and the Server's own containers.
const trustedAccepts = `		iifname { "lo", "wg0" } accept
		` + containerAccept + `
`

// protectPorts keeps a fenced Server's web traffic and public database ports off every interface but the mesh;
// the Apps' TCP and UDP ports are cut where they are forwarded (renderForwardChain). It hooks prerouting at
// -160, after connection tracking and before the lockdown (-150) and destination NAT (-100), so it drops only
// connections someone else opened: a reply to the Server's own connection passes. A connection opened from outside is
// dropped whatever its state, so fencing also cuts the ones already open. The Agent's own session goes on.
func protectPorts(fenced bool) string {
	var out strings.Builder
	out.WriteString(`	chain protect_ports {
		type filter hook prerouting priority -160; policy accept;
` + trustedAccepts + `		ct direction reply accept
`)
	if fenced {
		out.WriteString(`		fib daddr type local tcp dport { ` + fencedTCP + ` } counter drop
		fib daddr type local udp dport 443 counter drop
`)
	}
	out.WriteString("\t}\n")
	return out.String()
}

// renderContainerSubnets declares and refills the container subnet set, the sources trusted on containers' veths.
func renderContainerSubnets() string {
	return fmt.Sprintf(`table %[1]s {
	set container_subnets { type ipv4_addr; flags interval; }
}
flush set %[1]s container_subnets
add element %[1]s container_subnets { %[2]s }
`, table, ContainerRange)
}
