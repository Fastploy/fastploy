package hostpolicy

import (
	"context"
	"fmt"
	"strings"
)

// Firewall applies the firewall part of the desired state: the Agent's one table (agent/internal/firewall).
type Firewall func(context.Context, Host, Desired) error

// AccessChains renders the lockdown's part of a table: the blocking sets (statements after which table must be
// declared), and the chains to declare in it. `inbound` hooks prerouting at -150: after connection tracking (-200), so
// replies to the Server's own connections pass, and before destination NAT (-100), so web traffic and App Port
// Exposures are filtered on the port a visitor used. Traffic on the trusted interfaces, and those desired names, is
// accepted, then whatever the table's own trustedRules accept; past ICMP, DHCP replies and the blocked visitors, only
// what a rule opens is.
func AccessChains(table string, trusted, trustedRules []string, desired Desired) (sets, chains string) {
	interfaces := append(append([]string{}, trusted...), desired.TrustedInterfaces...)
	quoted := make([]string, len(interfaces))
	for index, name := range interfaces {
		quoted[index] = `"` + name + `"`
	}
	var accepts, rules strings.Builder
	for _, rule := range trustedRules {
		accepts.WriteString("\t\t" + rule + "\n")
	}
	if desired.Blocking != nil {
		sets = renderBlockingSets(table, desired.Blocking)
	}
	if desired.Blocking.active() {
		// After ICMP and DHCP replies, so a blocked country's router still answers; before any opened port.
		chains = blockingChain
		rules.WriteString("\t\tjump blocks\n")
	}
	for _, rule := range desired.Rules {
		rules.WriteString("\t\t" + renderRule(rule) + "\n")
	}
	// nft knows icmpv6 itself; it reads ipv6-icmp from /etc/protocols, which a minimal image leaves out.
	chains += fmt.Sprintf(`	chain inbound {
		type filter hook prerouting priority -150; policy accept;
		fib daddr type != local accept
		iifname { %s } accept
%s		ct state established,related accept
		meta l4proto { icmp, icmpv6 } accept
		udp dport { 68, 546 } accept
%s		counter drop
	}
`, strings.Join(quoted, ", "), accepts.String(), rules.String())
	return sets, chains
}

func renderRule(rule Rule) string {
	ports := fmt.Sprint(rule.PortStart)
	if rule.PortEnd != rule.PortStart {
		ports = fmt.Sprintf("%d-%d", rule.PortStart, rule.PortEnd)
	}
	match := fmt.Sprintf("%s dport %s accept", rule.Protocol, ports)
	if rule.Source == "" {
		return match
	}
	prefix, _ := parseSource(rule.Source)
	family := "ip"
	if prefix.Addr().Is6() {
		family = "ip6"
	}
	return fmt.Sprintf("%s saddr %s %s", family, prefix, match)
}
