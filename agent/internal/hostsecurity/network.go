package hostsecurity

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"net/netip"
	"regexp"
	"sort"
	"strconv"
	"strings"
)

type Listener struct {
	Protocol  string   `json:"protocol"`
	Address   string   `json:"address"`
	Port      int      `json:"port"`
	Processes []string `json:"processes"`
	// Scope is public for an address other machines on the internet can reach, private for private and
	// VPN ranges, and local for loopback.
	Scope string `json:"scope"`
}

type Firewall struct {
	NftablesTables []string `json:"nftablesTables"`
	UfwActive      bool     `json:"ufwActive"`
	// Filtering is whether Fastploy's lockdown filters incoming traffic: its chain `inbound` is loaded, in a generation
	// 2 Server's one table `inet fastploy` or in a generation 1 Server's `inet fastploy_access`.
	Filtering bool `json:"filtering"`
	// BlockedDrops counts the packets of blocked visitors since the last report, by country code, with
	// "addresses" for blocked addresses. Reading resets the counters, so each report carries its own drops.
	BlockedDrops map[string]int64 `json:"blockedDrops,omitempty"`
}

var processNamePattern = regexp.MustCompile(`\("([^"]+)",pid=`)

// privateRanges covers RFC 1918, carrier-grade NAT (Tailscale's range), unique-local and link-local.
var privateRanges = []netip.Prefix{
	netip.MustParsePrefix("10.0.0.0/8"),
	netip.MustParsePrefix("172.16.0.0/12"),
	netip.MustParsePrefix("192.168.0.0/16"),
	netip.MustParsePrefix("100.64.0.0/10"),
	netip.MustParsePrefix("fc00::/7"),
	netip.MustParsePrefix("fe80::/10"),
}

func collectListening(ctx context.Context, host Host, report *Report) error {
	output, err := host.Run(ctx, "ss", "-H", "-l", "-n", "-p", "-t", "-u")
	if err != nil {
		return err
	}
	report.Listening = parseListening(output)
	return nil
}

// parseListening reads `ss -H -l -n -p -t -u`: protocol, state, queues, local address, peer, processes.
func parseListening(output []byte) []Listener {
	seen := map[string]bool{}
	listeners := []Listener{}
	scanner := bufio.NewScanner(bytes.NewReader(output))
	for scanner.Scan() {
		fields := strings.Fields(scanner.Text())
		if len(fields) < 6 {
			continue
		}
		address, port, ok := splitAddress(fields[4])
		key := fields[0] + " " + address + " " + strconv.Itoa(port)
		if !ok || seen[key] {
			continue
		}
		seen[key] = true
		listeners = append(listeners, Listener{
			Protocol:  fields[0],
			Address:   address,
			Port:      port,
			Processes: processNames(strings.Join(fields[6:], " ")),
			Scope:     scope(address),
		})
	}
	return listeners
}

// splitAddress reads ss's local address: "0.0.0.0:22", "[::]:22", "127.0.0.53%lo:53", "*:68".
func splitAddress(value string) (string, int, bool) {
	separator := strings.LastIndex(value, ":")
	if separator <= 0 {
		return "", 0, false
	}
	port, err := strconv.Atoi(value[separator+1:])
	if err != nil {
		return "", 0, false
	}
	address := strings.Trim(value[:separator], "[]")
	if zone := strings.Index(address, "%"); zone >= 0 {
		address = address[:zone]
	}
	return address, port, true
}

func processNames(value string) []string {
	seen := map[string]bool{}
	for _, match := range processNamePattern.FindAllStringSubmatch(value, -1) {
		seen[match[1]] = true
	}
	names := []string{}
	for name := range seen {
		names = append(names, name)
	}
	sort.Strings(names)
	return names
}

func scope(address string) string {
	if address == "*" {
		return "public"
	}
	parsed, err := netip.ParseAddr(address)
	if err != nil {
		return "public"
	}
	switch {
	case parsed.IsUnspecified():
		return "public"
	case parsed.IsLoopback():
		return "local"
	}
	for _, prefix := range privateRanges {
		if prefix.Contains(parsed) {
			return "private"
		}
	}
	return "public"
}

func collectFirewall(ctx context.Context, host Host, report *Report) error {
	report.Firewall = Firewall{NftablesTables: []string{}}
	if status, err := host.Run(ctx, "ufw", "status"); err == nil {
		report.Firewall.UfwActive = strings.HasPrefix(strings.TrimSpace(string(status)), "Status: active")
	}
	tables, err := host.Run(ctx, "nft", "list", "tables")
	if err != nil {
		return err
	}
	for _, line := range strings.Split(string(tables), "\n") {
		if name, found := strings.CutPrefix(strings.TrimSpace(line), "table "); found {
			report.Firewall.NftablesTables = append(report.Firewall.NftablesTables, name)
			if lockdownTable(ctx, host, name) {
				report.Firewall.Filtering = true
				report.Firewall.BlockedDrops = blockedDrops(ctx, host, name)
			}
		}
	}
	return nil
}

// lockdownTable is whether the table holds the lockdown's chain: generation 1's own table always does, and generation
// 2's one table while a lockdown runs.
func lockdownTable(ctx context.Context, host Host, name string) bool {
	switch name {
	case "inet fastploy_access":
		return true
	case "inet fastploy":
		_, err := host.Run(ctx, "nft", "list", "chain", "inet", "fastploy", "inbound")
		return err == nil
	}
	return false
}

// blockedDrops reads and resets the drop counters of the lockdown's table, such as "inet fastploy". Missing counts
// are not a finding, so a failure leaves them out.
func blockedDrops(ctx context.Context, host Host, table string) map[string]int64 {
	family, name, _ := strings.Cut(table, " ")
	output, err := host.Run(ctx, "nft", "-j", "reset", "counters", "table", family, name)
	if err != nil {
		return nil
	}
	var listing struct {
		Nftables []struct {
			Counter *struct {
				Name    string `json:"name"`
				Packets int64  `json:"packets"`
			} `json:"counter"`
		} `json:"nftables"`
	}
	if json.Unmarshal(output, &listing) != nil {
		return nil
	}
	drops := map[string]int64{}
	for _, item := range listing.Nftables {
		if item.Counter == nil || item.Counter.Packets <= 0 {
			continue
		}
		if source, found := strings.CutPrefix(item.Counter.Name, "drops_"); found {
			if source != "addresses" {
				source = strings.ToUpper(source)
			}
			drops[source] += item.Counter.Packets
		}
	}
	if len(drops) == 0 {
		return nil
	}
	return drops
}
