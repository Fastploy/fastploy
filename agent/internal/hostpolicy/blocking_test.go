package hostpolicy

import (
	"fmt"
	"strings"
	"testing"
)

var blocking = Blocking{
	// Overlapping and adjacent entries, as people add them: nft refuses overlapping intervals.
	Addresses: []string{"203.0.113.0/25", "203.0.113.7", "203.0.113.128-203.0.113.200", "2001:db8::/48", "2001:db8::1"},
	Countries: []string{"US", "DE"},
	CountryRanges: map[string][]string{
		"US": {"3.0.0.0-3.0.0.255", "3.0.1.0-3.0.1.255", "2600::/48"},
		// 3.0.1.128/25 overlaps the US: the first country keeps it.
		"DE": {"3.0.1.128/25", "5.0.0.0", "2a00::-2a00::ff"},
	},
	CountryRangesHash: "hash-1",
	Exempt:            []string{"198.51.100.10", "104.16.0.0/13", "2606:4700::/32"},
}

func blockedState() Desired {
	desired := standard
	copyBlocking := blocking
	desired.Blocking = &copyBlocking
	return desired
}

// renderLockdown declares the lockdown's part of a table the way agent/internal/firewall does.
func renderLockdown(desired Desired) string {
	sets, chains := AccessChains("inet fastploy", []string{"lo", "tailscale0"}, nil, desired)
	return sets + "table inet fastploy {\n" + chains + "}\n"
}

func TestStandardOpensOnlyItsRules(t *testing.T) {
	want := `table inet fastploy {
	chain inbound {
		type filter hook prerouting priority -150; policy accept;
		fib daddr type != local accept
		iifname { "lo", "tailscale0", "wg0" } accept
		ct state established,related accept
		meta l4proto { icmp, icmpv6 } accept
		udp dport { 68, 546 } accept
		tcp dport 80 accept
		ip saddr 198.51.100.7/32 tcp dport 22 accept
		udp dport 51821 accept
		ip6 saddr 2001:db8::/32 tcp dport 30000-30010 accept
		counter drop
	}
}
`
	if rendered := renderLockdown(standard); rendered != want {
		t.Fatalf("firewall =\n%s", rendered)
	}
}

func TestBlockingDropsVisitorsBeforeAnyOpenedPortExceptWebOnPort80(t *testing.T) {
	rendered := renderLockdown(blockedState())
	want := `table inet fastploy {
	counter drops_addresses {}
	counter drops_de {}
	counter drops_us {}
	set exempt4 { type ipv4_addr; flags interval; }
	set exempt6 { type ipv6_addr; flags interval; }
	set blocked4 { type ipv4_addr; flags interval; }
	set blocked6 { type ipv6_addr; flags interval; }
	map countries4 { type ipv4_addr : counter; flags interval; }
	map countries6 { type ipv6_addr : counter; flags interval; }
}
flush set inet fastploy exempt4
flush set inet fastploy exempt6
flush set inet fastploy blocked4
flush set inet fastploy blocked6
flush map inet fastploy countries4
flush map inet fastploy countries6
add element inet fastploy exempt4 { 104.16.0.0-104.23.255.255, 198.51.100.10 }
add element inet fastploy exempt6 { 2606:4700::-2606:4700:ffff:ffff:ffff:ffff:ffff:ffff }
add element inet fastploy blocked4 { 203.0.113.0-203.0.113.200 }
add element inet fastploy blocked6 { 2001:db8::-2001:db8:0:ffff:ffff:ffff:ffff:ffff }
add element inet fastploy countries4 { 3.0.0.0-3.0.1.255 : "drops_us", 5.0.0.0 : "drops_de" }
add element inet fastploy countries6 { 2600::-2600::ffff:ffff:ffff:ffff:ffff : "drops_us", 2a00::-2a00::ff : "drops_de" }
table inet fastploy {
	chain blocks {
		tcp dport 80 return
		ip saddr @exempt4 return
		ip6 saddr @exempt6 return
		ip saddr @blocked4 counter name "drops_addresses" drop
		ip6 saddr @blocked6 counter name "drops_addresses" drop
		counter name ip saddr map @countries4 drop
		counter name ip6 saddr map @countries6 drop
	}
	chain inbound {
		type filter hook prerouting priority -150; policy accept;
		fib daddr type != local accept
		iifname { "lo", "tailscale0", "wg0" } accept
		ct state established,related accept
		meta l4proto { icmp, icmpv6 } accept
		udp dport { 68, 546 } accept
		jump blocks
		tcp dport 80 accept
		ip saddr 198.51.100.7/32 tcp dport 22 accept
		udp dport 51821 accept
		ip6 saddr 2001:db8::/32 tcp dport 30000-30010 accept
		counter drop
	}
}
`
	if rendered != want {
		t.Fatalf("firewall =\n%s", rendered)
	}
}

func TestEmptyBlockingEmptiesTheSetsAndDropsNothing(t *testing.T) {
	desired := standard
	desired.Blocking = &Blocking{}
	rendered := renderLockdown(desired)
	if strings.Contains(rendered, "jump blocks") || strings.Contains(rendered, "chain blocks") ||
		strings.Contains(rendered, "add element") {
		t.Fatalf("firewall =\n%s", rendered)
	}
	if !strings.Contains(rendered, "flush map inet fastploy countries4\n") {
		t.Fatalf("a set from an earlier block is not emptied:\n%s", rendered)
	}
}

func TestMergeSpansJoinsOnlyWithinAFamilyAndCounter(t *testing.T) {
	spans := append(spansOf([]string{"255.255.255.0/24", "10.0.0.0-10.0.0.9", "10.0.0.10"}, "a"),
		spansOf([]string{"::/127", "10.0.0.5-10.0.0.20", "10.0.0.30"}, "b")...)
	got := []string{}
	for _, s := range mergeSpans(spans) {
		got = append(got, renderSpan(s))
	}
	want := `10.0.0.0-10.0.0.9 : "a",10.0.0.10-10.0.0.20 : "b",10.0.0.30 : "b",255.255.255.0-255.255.255.255 : "a",::-::1 : "b"`
	if strings.Join(got, ",") != want {
		t.Fatalf("merged = %s", strings.Join(got, ","))
	}
}

func TestValidateRefusesBlockingItWouldNotRenderSafely(t *testing.T) {
	if err := blockedState().Validate(); err != nil {
		t.Fatal(err)
	}
	tooMany := make([]string, maxCountryRanges+1)
	for index := range tooMany {
		tooMany[index] = fmt.Sprintf("10.%d.%d.%d", index>>16&255, index>>8&255, index&255)
	}
	cases := map[string]func(*Blocking){
		"lowercase country": func(b *Blocking) { b.Countries = []string{"us"} },
		"injected country":  func(b *Blocking) { b.Countries = []string{`U"`} },
		"missing ranges":    func(b *Blocking) { b.Countries = []string{"FR"} },
		"reversed range":    func(b *Blocking) { b.CountryRanges = map[string][]string{"US": {"3.0.0.9-3.0.0.1"}, "DE": nil} },
		"mixed families":    func(b *Blocking) { b.CountryRanges = map[string][]string{"US": {"3.0.0.1-2600::"}, "DE": nil} },
		"bad address":       func(b *Blocking) { b.Addresses = []string{"203.0.113.7; accept"} },
		"zoned address":     func(b *Blocking) { b.Addresses = []string{"fe80::1%eth0"} },
		"bad exempt":        func(b *Blocking) { b.Exempt = []string{"anyone"} },
		"too many":          func(b *Blocking) { b.Addresses = make([]string, maxBlockedAddresses+1) },
		"too many ranges":   func(b *Blocking) { b.Countries = []string{"US"}; b.CountryRanges = map[string][]string{"US": tooMany} },
	}
	for name, change := range cases {
		desired := blockedState()
		copyBlocking := blocking
		change(&copyBlocking)
		desired.Blocking = &copyBlocking
		if err := desired.Validate(); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}
