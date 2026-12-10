package hostpolicy

import (
	"context"
	"fmt"
	"strings"
)

const (
	firewallFile = "/etc/fastploy/access.nft"
	firewallUnit = "fastploy-access-firewall.service"
	unitFile     = "/etc/systemd/system/" + firewallUnit
	nftBinary    = "/usr/sbin/nft"
	accessTable  = "inet fastploy_access"
)

// Firewall applies the firewall part of the desired state: AccessFirewall on a generation 1 Server, the Agent's one
// table (agent/internal/firewall) on a generation 2 Server.
type Firewall func(context.Context, Host, Desired) error

// alwaysTrusted interfaces never reach the internet: loopback, the pod network, and Tailscale.
var alwaysTrusted = []string{"lo", "cni0", "flannel.1", "tailscale0"}

// renderFirewall writes the table that filters traffic addressed to this Server. Fastploy's `inet fastploy` table
// (-310) keeps protecting the cluster's private ports on its own.
func renderFirewall(desired Desired) string {
	sets, chains := AccessChains(accessTable, alwaysTrusted, nil, desired)
	return fmt.Sprintf(`# Managed by Fastploy. Change these rules on the Compute's Security tab.
table %[1]s {}
flush table %[1]s
%[2]stable %[1]s {
%[3]s}
`, accessTable, sets, chains)
}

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

const firewallUnitContent = `[Unit]
Description=Fastploy firewall rules
DefaultDependencies=no
Before=network-pre.target
Wants=network-pre.target
After=local-fs.target nftables.service fastploy-firewall.service
[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=` + nftBinary + ` -f ` + firewallFile + `
[Install]
WantedBy=multi-user.target
`

// AccessFirewall is a generation 1 Server's firewall: its own table, `inet fastploy_access`, next to the installer's
// `inet fastploy`, loaded atomically after nft checks it and kept across restarts by a unit of its own.
func AccessFirewall(ctx context.Context, host Host, desired Desired) error {
	if desired.Lockdown == LockdownOff {
		return removeFirewall(ctx, host)
	}
	if err := host.WriteFile(firewallFile, []byte(renderFirewall(desired)), 0o600); err != nil {
		return err
	}
	if _, err := host.Run(ctx, nftBinary, "-c", "-f", firewallFile); err != nil {
		return fmt.Errorf("firewall rules were refused: %w", err)
	}
	if _, err := host.Run(ctx, nftBinary, "-f", firewallFile); err != nil {
		return err
	}
	if err := host.WriteFile(unitFile, []byte(firewallUnitContent), 0o644); err != nil {
		return err
	}
	if _, err := host.Run(ctx, "systemctl", "daemon-reload"); err != nil {
		return err
	}
	_, err := host.Run(ctx, "systemctl", "enable", firewallUnit)
	return err
}

func removeFirewall(ctx context.Context, host Host) error {
	if _, err := host.Stat(firewallFile); err != nil {
		return nil
	}
	_, _ = host.Run(ctx, "systemctl", "disable", firewallUnit)
	if err := host.Remove(unitFile); err != nil {
		return err
	}
	if err := host.Remove(firewallFile); err != nil {
		return err
	}
	_, _ = host.Run(ctx, "systemctl", "daemon-reload")
	// The table may already be gone, for example after someone flushed the ruleset.
	_, _ = host.Run(ctx, nftBinary, "delete", "table", "inet", "fastploy_access")
	return nil
}
