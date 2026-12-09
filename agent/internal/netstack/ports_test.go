package netstack

import (
	"net/netip"
	"strings"
	"testing"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

// published is compute() with production's web publishing a TCP port to any Replica and a UDP port that keeps the
// client's address, and the database a port while it has no ready Replica.
func published() v1.NetConfig {
	document := compute()
	document.Ports = []v1.PublicPort{
		{Port: 30882, Protocol: "UDP", Address: "10.43.0.1", Target: 7882, KeepClientAddress: true},
		{Port: 41234, Protocol: "TCP", Address: "10.43.0.1", Target: 7880},
		{Port: 30882, Protocol: "TCP", Address: "10.43.0.1", Target: 7881, KeepClientAddress: true},
		{Port: 30306, Protocol: "TCP", Address: "10.43.0.2", Target: 3306},
	}
	return document
}

// The table on a Server with a Replica of web (10.42.0.0/23), on one without (10.42.4.0/23), and with no port.
func TestThePortsTableTranslatesEachPublicPortToItsEndpoints(t *testing.T) {
	golden(t, "ports/compute.nft", RenderPorts(published(), netip.MustParsePrefix("10.42.0.0/23")))
	golden(t, "ports/no-replica.nft", RenderPorts(published(), netip.MustParsePrefix("10.42.4.0/23")))
	golden(t, "ports/empty.nft", RenderPorts(v1.NetConfig{}, netip.MustParsePrefix("10.42.0.0/23")))
}

func TestAPortKeepingTheClientsAddressReachesOnlyThisServersReplicas(t *testing.T) {
	rendered := RenderPorts(published(), netip.MustParsePrefix("10.42.0.0/23"))
	for _, want := range []string{
		"chain udp_30882 {\n\t\tnumgen random mod 1 vmap { 0 : goto udp_30882_0 }",
		"chain udp_30882_0 {\n\t\tmeta l4proto udp dnat to 10.42.0.4:7882\n",
		"chain tcp_41234 {\n\t\tnumgen random mod 2 vmap",
		"meta mark set meta mark | 0x00008000\n\t\tmeta l4proto tcp dnat to 10.42.2.3:7880",
	} {
		if !strings.Contains(rendered, want) {
			t.Errorf("no %q in\n%s", want, rendered)
		}
	}
	if strings.Contains(rendered, "30306") {
		t.Error("a port without a ready Replica is in the map")
	}
	elsewhere := RenderPorts(published(), netip.MustParsePrefix("10.42.4.0/23"))
	if strings.Contains(elsewhere, "30882") || !strings.Contains(elsewhere, "41234 : goto tcp_41234") {
		t.Errorf("a Server without a Replica:\n%s", elsewhere)
	}
}

func TestADocumentWithAPortItCannotPublishIsRefused(t *testing.T) {
	cases := map[string]func(*v1.NetConfig){
		"below 1024":        func(d *v1.NetConfig) { d.Ports[0].Port = 1023 },
		"above 65535":       func(d *v1.NetConfig) { d.Ports[0].Port = 65536 },
		"Fastploy's own":    func(d *v1.NetConfig) { d.Ports[0].Port = 5432 },
		"WireGuard's":       func(d *v1.NetConfig) { d.Ports[0].Port = 51820 },
		"another protocol":  func(d *v1.NetConfig) { d.Ports[0].Protocol = "SCTP" },
		"a number twice":    func(d *v1.NetConfig) { d.Ports[1].Port, d.Ports[1].Protocol = 30882, "UDP" },
		"no such address":   func(d *v1.NetConfig) { d.Ports[0].Address = "10.43.0.9" },
		"no App port":       func(d *v1.NetConfig) { d.Ports[0].Target = 0 },
		"an App port above": func(d *v1.NetConfig) { d.Ports[0].Target = 70000 },
	}
	if err := ValidateNet(published()); err != nil {
		t.Fatalf("a valid document was refused: %v", err)
	}
	for name, change := range cases {
		document := published()
		change(&document)
		if err := ValidateNet(document); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}
