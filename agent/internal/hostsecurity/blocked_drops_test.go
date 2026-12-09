package hostsecurity

import (
	"context"
	"reflect"
	"testing"
	"time"
)

const resetCounters = "nft -j reset counters table inet fastploy_access"

func TestCollectReadsAndResetsTheBlockedDropCounters(t *testing.T) {
	host := ubuntuServer(t)
	host.commands["nft list tables"] = "table inet fastploy\ntable inet fastploy_access\n"
	// The output of nft 1.0.9 on a Server blocking two countries and some addresses.
	host.commands[resetCounters] = `{"nftables": [{"metainfo": {"version": "1.0.9", "json_schema_version": 1}},
		{"counter": {"family": "inet", "name": "drops_addresses", "table": "fastploy_access", "handle": 1, "packets": 4, "bytes": 240}},
		{"counter": {"family": "inet", "name": "drops_us", "table": "fastploy_access", "handle": 2, "packets": 120, "bytes": 7200}},
		{"counter": {"family": "inet", "name": "drops_cn", "table": "fastploy_access", "handle": 3, "packets": 0, "bytes": 0}},
		{"counter": {"family": "inet", "name": "other", "table": "fastploy_access", "handle": 4, "packets": 9, "bytes": 9}}]}`

	report := Collect(context.Background(), host, time.Now())

	want := map[string]int64{"addresses": 4, "US": 120}
	if !reflect.DeepEqual(report.Firewall.BlockedDrops, want) || !report.Firewall.Filtering || len(report.Errors) != 0 {
		t.Fatalf("firewall = %+v, errors = %v", report.Firewall, report.Errors)
	}
}

// A Server with the Agent's one table (agent/internal/firewall): the lockdown filters while its chain is loaded in it,
// and its drop counters are that table's.
func TestTheOneTableFiltersWhileItHoldsTheLockdownsChain(t *testing.T) {
	host := ubuntuServer(t)
	host.commands["nft list tables"] = "table inet fastploy\ntable ip filter\n"
	report := Collect(context.Background(), host, time.Now())
	if report.Firewall.Filtering || report.Firewall.BlockedDrops != nil {
		t.Fatalf("without the lockdown's chain: %+v", report.Firewall)
	}

	host.commands["nft list chain inet fastploy inbound"] = "table inet fastploy {\n\tchain inbound {\n\t}\n}\n"
	host.commands["nft -j reset counters table inet fastploy"] = `{"nftables": [
		{"counter": {"family": "inet", "name": "drops_de", "table": "fastploy", "handle": 7, "packets": 31, "bytes": 1860}}]}`
	report = Collect(context.Background(), host, time.Now())
	if !report.Firewall.Filtering || !reflect.DeepEqual(report.Firewall.BlockedDrops, map[string]int64{"DE": 31}) {
		t.Fatalf("with the lockdown's chain: %+v", report.Firewall)
	}
}

func TestBlockedDropsAreLeftOutWhenNothingCountedOrTheCountersCannotBeRead(t *testing.T) {
	host := ubuntuServer(t)
	if drops := blockedDrops(context.Background(), host, "inet fastploy_access"); drops != nil {
		t.Fatalf("drops = %v", drops)
	}
	host.commands[resetCounters] = "not json"
	if drops := blockedDrops(context.Background(), host, "inet fastploy_access"); drops != nil {
		t.Fatalf("drops = %v", drops)
	}
	host.commands[resetCounters] = `{"nftables": [{"counter": {"name": "drops_us", "packets": 0}}]}`
	if drops := blockedDrops(context.Background(), host, "inet fastploy_access"); drops != nil {
		t.Fatalf("drops = %v", drops)
	}
	host.failing[resetCounters] = true
	if drops := blockedDrops(context.Background(), host, "inet fastploy_access"); drops != nil {
		t.Fatalf("drops = %v", drops)
	}
}
