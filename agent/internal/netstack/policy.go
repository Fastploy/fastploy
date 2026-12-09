package netstack

import (
	"fmt"
	"maps"
	"net/netip"
	"slices"
	"strconv"
	"strings"

	"github.com/fastploy/fastploy/agent/internal/firewall"
	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

// policyTable is the Agent's nftables table of Traffic rules, apart from the firewall's inet fastploy and the private
// addresses' ip fastploy_vip, and loaded in the same transaction as the latter.
const policyTable = "ip fastploy_policy"

// NotInternet are the ranges no Traffic rule's internet holds: the private and shared (CGNAT) ranges the Servers, the
// containers, the private addresses and the mesh use, loopback, link-local with the cloud metadata address
// 169.254.169.254, multicast and reserved addresses. Every other IPv4 address is the internet.
var NotInternet = []string{
	"0.0.0.0/8",
	"10.0.0.0/8",
	"100.64.0.0/10",
	"127.0.0.0/8",
	"169.254.0.0/16",
	"172.16.0.0/12",
	"192.168.0.0/16",
	"224.0.0.0/4",
	"240.0.0.0/4",
}

// identities are the Compute's containers grouped the way the chains match them.
type identities struct {
	// byAddress is each container's identity, the Agent's own (local) over the document's.
	byAddress map[netip.Addr]v1.Member
	apps      map[string][]netip.Addr // a_<app>: the App's Replicas
	tasks     map[string][]netip.Addr // t_<app>: its tasks
	poolers   map[string][]netip.Addr // p_<app>: its connection pooler
	envs      map[string][]netip.Addr // e_<environment>: every container of the Environment but its builds
	clients   map[string][]netip.Addr // c_<environment>: its poolers and backups, which every database admits
	backups   map[string]bool         // the Apps with a backup running
}

func groupIdentities(document v1.NetConfig, local []v1.Member) identities {
	ids := identities{byAddress: map[netip.Addr]v1.Member{}, apps: map[string][]netip.Addr{},
		tasks: map[string][]netip.Addr{}, poolers: map[string][]netip.Addr{}, envs: map[string][]netip.Addr{},
		clients: map[string][]netip.Addr{}, backups: map[string]bool{}}
	for _, member := range slices.Concat(document.Isolation.Members, local) {
		address, err := netip.ParseAddr(member.Address)
		if err == nil {
			ids.byAddress[address] = member
		}
	}
	for _, address := range memberAddresses(ids.byAddress) {
		member := ids.byAddress[address]
		switch member.Role {
		case v1.RoleApp:
			ids.apps[member.App] = append(ids.apps[member.App], address)
		case v1.RoleTask:
			ids.tasks[member.App] = append(ids.tasks[member.App], address)
		case v1.RolePooler:
			ids.poolers[member.App] = append(ids.poolers[member.App], address)
			ids.clients[member.Environment] = append(ids.clients[member.Environment], address)
		case v1.RoleBackup:
			ids.backups[member.App] = true
			ids.clients[member.Environment] = append(ids.clients[member.Environment], address)
		case v1.RoleBuild:
			continue
		}
		ids.envs[member.Environment] = append(ids.envs[member.Environment], address)
	}
	return ids
}

// RenderPolicy is the Traffic rules' table for the document and the containers this Server started that the document
// does not hold yet (local), as a file `nft -f` loads in one transaction.
//
// Every container has an identity: its App, Environment and role. A new connection from a container jumps through the
// outbound map to its App's out_<app> chain (a task's to its App's, a pooler's to pout_<app>, a backup's to
// bout_<app>, a build's to build_out), on the Server it leaves, whether it goes to another container (forward) or to
// the Server itself (input); a new connection to a container jumps through the inbound map to its App's in_<app>
// chain (a pooler's to pin_<app>; tasks, backups and builds admit nothing), on the Server it reaches, from another
// container (forward) or from a process on the Server, the proxy (output). So both ends hold the rule: a preview's
// container is refused by its own Server and by production's. A chain returns to admit, and the packet goes on, and
// drops otherwise; a container with no identity (not in the members set) sends and receives nothing. Established connections and their related packets pass, and
// a container reaching itself through its private address (firewall.HairpinMark) too.
//
// What each rule admits:
//   - Inbound ALLOW_ALL: the proxy and the Environment; INTERNET_ONLY: the proxy and the Environment's poolers and
//     backups; ENVIRONMENT_ONLY: the Environment; DENY_ALL: the Environment's poolers and backups. With peers, the
//     Environment is those Apps and their tasks, and the poolers and backups are admitted too. Its TCP and UDP ports
//     admit anyone, and a public database's port the proxy.
//   - Outbound ALLOW_ALL: the internet and the Environment; INTERNET_ONLY: the internet; ENVIRONMENT_ONLY: the
//     Environment, with peers those Apps and their poolers; DENY_ALL: nothing. Every rule but DENY_ALL reaches the
//     Servers' resolver on port 53.
//
// The proxy is any source outside the container network (a Server's process over wg0, or a visitor through a TCP or
// UDP port's destination NAT) or a Server's gateway (a process on the Server). Nothing crosses Environments.
func RenderPolicy(document v1.NetConfig, local []v1.Member) string {
	ids := groupIdentities(document, local)
	rules := rulesOf(document)
	var out strings.Builder
	fmt.Fprintf(&out, `# Managed by Fastploy's Agent from its network document; loaded whole with nft -f.
table %[1]s {}
delete table %[1]s
table %[1]s {
`, policyTable)
	writeSet(&out, "not_internet", "flags interval; ", NotInternet)
	writeSet(&out, "hosts", "", addressStrings(parseAddresses(document.Isolation.Hosts)))
	writeRegistry(&out, document.Isolation.Registry)
	writeSet(&out, "members", "", addressStrings(memberAddresses(ids.byAddress)))
	apps, environments := namesOf(document, ids)
	for _, app := range apps {
		writeSet(&out, "a_"+app, "", addressStrings(ids.apps[app]))
		writeSet(&out, "t_"+app, "", addressStrings(ids.tasks[app]))
		writeSet(&out, "p_"+app, "", addressStrings(ids.poolers[app]))
	}
	for _, environment := range environments {
		writeSet(&out, "e_"+environment, "", addressStrings(ids.envs[environment]))
		writeSet(&out, "c_"+environment, "", addressStrings(ids.clients[environment]))
	}
	outbound, inbound := verdicts(ids, rules)
	writeMap(&out, "outbound", outbound)
	writeMap(&out, "inbound", inbound)
	fmt.Fprintf(&out, `	chain forward {
		type filter hook forward priority filter; policy accept;
		ct state established,related accept
		meta mark & 0x%08[1]x == 0x%08[1]x accept
		iifname "%[2]s*" ip saddr != @members counter drop
		iifname "%[2]s*" ip saddr vmap @outbound
		oifname "%[2]s*" ip daddr != @members counter drop
		oifname "%[2]s*" ip daddr vmap @inbound
	}
	chain input {
		type filter hook input priority filter; policy accept;
		iifname != "%[2]s*" accept
		ct state established,related accept
		ip saddr != @members counter drop
		ip saddr vmap @outbound
	}
	chain output {
		type filter hook output priority filter; policy accept;
		oifname != "%[2]s*" accept
		ct state established,related accept
		ip daddr != @members counter drop
		ip daddr vmap @inbound
	}
`, firewall.HairpinMark, HostPrefix)
	writeChain(&out, "build_out", []string{dnsRule, internetRule, "ip daddr . tcp dport @registry return"})
	for _, app := range apps {
		rule, ok := rules[app]
		if !ok {
			continue
		}
		writeChain(&out, "in_"+app, inboundRules(rule))
		writeChain(&out, "out_"+app, outboundRules(rule))
		if ids.backups[app] {
			writeChain(&out, "bout_"+app, []string{dnsRule, internetRule, "ip daddr @a_" + app + " return"})
		}
		if rule.Pooler != nil {
			writeChain(&out, "pin_"+app, poolerInboundRules(rule))
			writeChain(&out, "pout_"+app, []string{dnsRule,
				fmt.Sprintf("ip daddr @a_%s tcp dport %d return", app, rule.Pooler.Database)})
		}
	}
	out.WriteString("}\n")
	return out.String()
}

// RemovePolicy deletes the table, as uninstall does.
const RemovePolicy = "table " + policyTable + " {}\ndelete table " + policyTable + "\n"

const (
	dnsRule      = "ip daddr @hosts meta l4proto { tcp, udp } th dport 53 return"
	internetRule = "ip daddr != @not_internet return"
)

// rulesOf are the document's rules by App, each App's peers kept to Apps of its own Environment: nothing crosses
// Environments, whatever the document says.
func rulesOf(document v1.NetConfig) map[string]v1.TrafficRules {
	environmentOf := map[string]string{}
	for _, rule := range document.Isolation.Apps {
		environmentOf[rule.App] = rule.Environment
	}
	rules := map[string]v1.TrafficRules{}
	for _, rule := range document.Isolation.Apps {
		if rule.Peers != nil {
			peers := []string{}
			for _, peer := range *rule.Peers {
				if environmentOf[peer] == rule.Environment && !slices.Contains(peers, peer) {
					peers = append(peers, peer)
				}
			}
			slices.Sort(peers)
			rule.Peers = &peers
		}
		rules[rule.App] = rule
	}
	return rules
}

// proxyRules match the proxy: a source outside the container network, or a Server's gateway.
func proxyRules(match string) []string {
	return []string{
		fmt.Sprintf("ip saddr != %s %sreturn", ContainerRange, match),
		fmt.Sprintf("ip saddr @hosts %sreturn", match),
	}
}

// ContainerRange is the Compute's container network.
const ContainerRange = "10.42.0.0/16"

// environmentSources are who an App's Environment is, as a source: the Environment, or its peers and their tasks.
func environmentSources(rule v1.TrafficRules, match string) []string {
	if rule.Peers == nil {
		return []string{fmt.Sprintf("ip saddr @e_%s %sreturn", rule.Environment, match)}
	}
	var out []string
	for _, peer := range *rule.Peers {
		out = append(out, fmt.Sprintf("ip saddr @a_%s %sreturn", peer, match),
			fmt.Sprintf("ip saddr @t_%s %sreturn", peer, match))
	}
	return out
}

func inboundRules(rule v1.TrafficRules) []string {
	var out []string
	clients := fmt.Sprintf("ip saddr @c_%s return", rule.Environment)
	switch rule.Inbound {
	case v1.TrafficAllowAll:
		out = append(out, proxyRules("")...)
		if rule.Peers != nil {
			out = append(out, clients)
		}
		out = append(out, environmentSources(rule, "")...)
	case v1.TrafficInternetOnly:
		out = append(out, proxyRules("")...)
		out = append(out, clients)
	case v1.TrafficEnvironmentOnly:
		if rule.Peers != nil {
			out = append(out, clients)
		}
		out = append(out, environmentSources(rule, "")...)
	default:
		out = append(out, clients)
	}
	if len(rule.ProxyPorts) > 0 {
		out = append(out, proxyRules(fmt.Sprintf("tcp dport %s ", portSet(rule.ProxyPorts)))...)
	}
	for _, protocol := range []string{"TCP", "UDP"} {
		var ports []int
		for _, port := range rule.Ports {
			if port.Protocol == protocol {
				ports = append(ports, port.Port)
			}
		}
		if len(ports) > 0 {
			out = append(out, fmt.Sprintf("%s dport %s return", strings.ToLower(protocol), portSet(ports)))
		}
	}
	return out
}

func outboundRules(rule v1.TrafficRules) []string {
	if rule.Outbound == v1.TrafficDenyAll || !slices.Contains([]string{v1.TrafficAllowAll, v1.TrafficInternetOnly,
		v1.TrafficEnvironmentOnly}, rule.Outbound) {
		return nil
	}
	out := []string{dnsRule}
	if rule.Outbound != v1.TrafficEnvironmentOnly {
		out = append(out, internetRule)
	}
	if rule.Outbound == v1.TrafficInternetOnly {
		return out
	}
	if rule.Peers == nil {
		return append(out, fmt.Sprintf("ip daddr @e_%s return", rule.Environment))
	}
	for _, peer := range *rule.Peers {
		out = append(out, fmt.Sprintf("ip daddr @a_%s return", peer), fmt.Sprintf("ip daddr @p_%s return", peer))
	}
	return out
}

// poolerInboundRules admit to a database's pooler, on its ports, what the database admits from its Environment, and
// the proxy on its public port while the database is public.
func poolerInboundRules(rule v1.TrafficRules) []string {
	var out []string
	if rule.Inbound == v1.TrafficAllowAll || rule.Inbound == v1.TrafficEnvironmentOnly {
		out = environmentSources(rule, fmt.Sprintf("tcp dport %s ", portSet(rule.Pooler.Ports)))
	}
	if rule.Pooler.Public != nil {
		out = append(out, proxyRules(fmt.Sprintf("tcp dport %d ", *rule.Pooler.Public))...)
	}
	return out
}

// verdicts are the outbound and inbound maps' elements: each container's address and the chain its connections jump
// to, or drop.
func verdicts(ids identities, rules map[string]v1.TrafficRules) (outbound, inbound []string) {
	for _, address := range memberAddresses(ids.byAddress) {
		member := ids.byAddress[address]
		_, known := rules[member.App]
		out, in := "drop", "drop"
		switch {
		case member.Role == v1.RoleBuild:
			out = "jump build_out"
		case !known:
		case member.Role == v1.RoleApp:
			out, in = "jump out_"+member.App, "jump in_"+member.App
		case member.Role == v1.RoleTask:
			out = "jump out_" + member.App
		case member.Role == v1.RoleBackup:
			out = "jump bout_" + member.App
		case member.Role == v1.RolePooler && rules[member.App].Pooler != nil:
			out, in = "jump pout_"+member.App, "jump pin_"+member.App
		}
		outbound = append(outbound, fmt.Sprintf("%s : %s", address, out))
		inbound = append(inbound, fmt.Sprintf("%s : %s", address, in))
	}
	return outbound, inbound
}

// namesOf are every App and Environment a set is declared for: those of the rules, their peers and the members.
func namesOf(document v1.NetConfig, ids identities) (apps, environments []string) {
	appSet, environmentSet := map[string]bool{}, map[string]bool{}
	for _, rule := range document.Isolation.Apps {
		appSet[rule.App], environmentSet[rule.Environment] = true, true
		if rule.Peers != nil {
			for _, peer := range *rule.Peers {
				appSet[peer] = true
			}
		}
	}
	for _, member := range ids.byAddress {
		appSet[member.App], environmentSet[member.Environment] = true, true
	}
	return slices.Sorted(maps.Keys(appSet)), slices.Sorted(maps.Keys(environmentSet))
}

func writeSet(out *strings.Builder, name, flags string, elements []string) {
	fmt.Fprintf(out, "\tset %s {\n\t\ttype ipv4_addr; %s\n", name, flags)
	if len(elements) > 0 {
		fmt.Fprintf(out, "\t\telements = { %s }\n", strings.Join(elements, ", "))
	}
	out.WriteString("\t}\n")
}

// writeRegistry declares the registry's addresses and ports, which builds reach over TCP.
func writeRegistry(out *strings.Builder, registry []string) {
	var elements []string
	for _, entry := range registry {
		if address, err := netip.ParseAddrPort(entry); err == nil && address.Addr().Is4() {
			elements = append(elements, fmt.Sprintf("%s . %d", address.Addr(), address.Port()))
		}
	}
	slices.Sort(elements)
	out.WriteString("\tset registry {\n\t\ttype ipv4_addr . inet_service;\n")
	if elements = slices.Compact(elements); len(elements) > 0 {
		fmt.Fprintf(out, "\t\telements = { %s }\n", strings.Join(elements, ", "))
	}
	out.WriteString("\t}\n")
}

func writeMap(out *strings.Builder, name string, elements []string) {
	fmt.Fprintf(out, "\tmap %s {\n\t\ttype ipv4_addr : verdict;\n", name)
	if len(elements) > 0 {
		fmt.Fprintf(out, "\t\telements = { %s }\n", strings.Join(elements, ", "))
	}
	out.WriteString("\t}\n")
}

// writeChain writes a chain that returns on any of rules and drops otherwise.
func writeChain(out *strings.Builder, name string, rules []string) {
	fmt.Fprintf(out, "\tchain %s {\n", name)
	for _, rule := range rules {
		fmt.Fprintf(out, "\t\t%s\n", rule)
	}
	out.WriteString("\t\tcounter drop\n\t}\n")
}

func portSet(ports []int) string {
	sorted := slices.Clone(ports)
	slices.Sort(sorted)
	sorted = slices.Compact(sorted)
	if len(sorted) == 1 {
		return strconv.Itoa(sorted[0])
	}
	words := make([]string, len(sorted))
	for index, port := range sorted {
		words[index] = strconv.Itoa(port)
	}
	return "{ " + strings.Join(words, ", ") + " }"
}

func parseAddresses(values []string) []netip.Addr {
	out := make([]netip.Addr, 0, len(values))
	for _, value := range values {
		if address, err := netip.ParseAddr(value); err == nil && address.Is4() {
			out = append(out, address)
		}
	}
	slices.SortFunc(out, netip.Addr.Compare)
	return slices.Compact(out)
}

func addressStrings(addresses []netip.Addr) []string {
	out := make([]string, len(addresses))
	for index, address := range addresses {
		out[index] = address.String()
	}
	return out
}

func memberAddresses(members map[netip.Addr]v1.Member) []netip.Addr {
	return slices.SortedFunc(maps.Keys(members), netip.Addr.Compare)
}
