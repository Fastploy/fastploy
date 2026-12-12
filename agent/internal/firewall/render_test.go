package firewall

import (
	"flag"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/fastploy/fastploy/agent/internal/hostpolicy"
	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	"github.com/fastploy/fastploy/agent/internal/registry"
)

var update = flag.Bool("update", false, "rewrite the golden files of the rendered table")

// standard is a lockdown as the control plane sends it for a Server of the Agent's (security-policy.service.ts): web
// traffic to anyone and to Cloudflare, WireGuard, an App public port to anyone and one to its allowed addresses, a
// UDP range, public PostgreSQL, SSH from an office, and blocked visitors.
func standard() *hostpolicy.Desired {
	return &hostpolicy.Desired{
		Revision: "rev-1",
		Lockdown: hostpolicy.LockdownStandard,
		Rules: []hostpolicy.Rule{
			{Protocol: "tcp", PortStart: 80, PortEnd: 80},
			{Protocol: "tcp", PortStart: 443, PortEnd: 443, Source: "173.245.48.0/20"},
			{Protocol: "udp", PortStart: 51820, PortEnd: 51820},
			{Protocol: "tcp", PortStart: 30500, PortEnd: 30500},
			{Protocol: "tcp", PortStart: 30600, PortEnd: 30600, Source: "203.0.113.0/24"},
			{Protocol: "tcp", PortStart: 30600, PortEnd: 30600, Source: "198.51.100.7"},
			{Protocol: "udp", PortStart: 30601, PortEnd: 30610},
			{Protocol: "udp", PortStart: 30605, PortEnd: 30620},
			{Protocol: "tcp", PortStart: 5432, PortEnd: 5432},
			{Protocol: "tcp", PortStart: 22, PortEnd: 22, Source: "192.0.2.0/24"},
			{Protocol: "tcp", PortStart: 22, PortEnd: 22, Source: "2001:db8:5::/48"},
			{Protocol: "tcp", PortStart: 30600, PortEnd: 30600, Source: "2001:db8::7"},
		},
		Blocking: &hostpolicy.Blocking{
			Addresses:         []string{"203.0.113.66", "2001:db8::/48"},
			Countries:         []string{"DE"},
			CountryRangesHash: "9b8a",
			CountryRanges:     map[string][]string{"DE": {"5.0.0.0/16", "2a00::-2a00::ff"}},
			Exempt:            []string{"173.245.48.0/20"},
		},
	}
}

// The table in each profile, as nft loads it. Run `go test ./internal/firewall -run Golden -update` after a deliberate
// change, and read the difference.
func TestGoldenTableInEachProfile(t *testing.T) {
	off := standard()
	off.Lockdown = hostpolicy.LockdownOff
	unblocked := standard()
	unblocked.Blocking = &hostpolicy.Blocking{Exempt: []string{"173.245.48.0/20"}}
	for name, state := range map[string]State{
		// Installed, before the control plane's first security state: only the port protection, the probe and the
		// container subnet set.
		"installed": {},
		"lockdown":  {Security: standard()},
		// Blocking nobody: the sets are emptied and no chain jumps to them.
		"lockdown-unblocked": {Security: unblocked},
		// The lockdown off: no inbound chain.
		"lockdown-off": {Security: off},
		"fenced":       {Fenced: true, Security: standard()},
		// A hub with its container subnet: the hairpin's source, and the pairs it forwards over wg0.
		"hub": {Network: Network{ContainerSubnet: "10.42.4.0/23", Forward: []v1.MeshForward{
			{From: "10.192.37.2/32", To: "10.192.37.3/32"}, {From: "10.42.2.0/23", To: "10.42.6.0/23"},
		}}},
	} {
		t.Run(name, func(t *testing.T) {
			path := filepath.Join("testdata", name+".nft")
			rendered := Render(state)
			if *update {
				if err := os.WriteFile(path, []byte(rendered), 0o644); err != nil {
					t.Fatal(err)
				}
			}
			golden, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			if rendered != string(golden) {
				t.Fatalf("%s differs from the rendered table:\n%s", path, rendered)
			}
		})
	}
}

func TestEveryRenderingReplacesTheChainsAStateMayNotHave(t *testing.T) {
	for _, state := range []State{{}, {Security: standard()}, {Fenced: true}} {
		rendered := Render(state)
		for _, statement := range []string{"flush table inet fastploy\n", "destroy chain inet fastploy inbound\n",
			"destroy chain inet fastploy blocks\n"} {
			if !strings.Contains(rendered, statement) {
				t.Errorf("%+v: no %q", state, statement)
			}
		}
	}
	// A lockdown turned off leaves no blocking sets behind; one that blocks keeps them, refilled.
	if rendered := Render(State{}); !strings.Contains(rendered, "destroy map inet fastploy countries4\n") {
		t.Error("the blocking sets stay after the lockdown")
	}
	if rendered := Render(State{Security: standard()}); strings.Contains(rendered, "destroy set inet fastploy blocked4") ||
		!strings.Contains(rendered, "flush set inet fastploy blocked4\n") {
		t.Error("the blocking sets are not refilled")
	}
}

func TestTheFencedProfileClosesWebTrafficAndTheAppsPorts(t *testing.T) {
	normal, fenced := Render(State{Security: standard()}), Render(State{Fenced: true, Security: standard()})
	for _, rule := range []string{
		"fib daddr type local tcp dport { 80, 443, 5432, 6379, 6543, 27017 } counter drop",
		"fib daddr type local udp dport 443 counter drop",
		`iifname != "wg0" iifname != "fpc*" ct status & dnat == dnat counter drop`,
	} {
		if strings.Contains(normal, rule) || !strings.Contains(fenced, rule) {
			t.Errorf("%q: in the normal profile %v, fenced %v", rule, strings.Contains(normal, rule), strings.Contains(fenced, rule))
		}
	}
	// After the mesh and the Server's own containers are trusted.
	for _, accept := range []string{`iifname { "lo", "wg0" } accept`, containerAccept} {
		if strings.Index(fenced, "tcp dport { 80, 443") < strings.Index(fenced, accept) {
			t.Errorf("the fenced drops come before %q", accept)
		}
	}
}

// No public port range is left to keep to the mesh; a port nothing translates or listens on is
// closed by itself.
func TestNoPublicPortRangeIsKeptAside(t *testing.T) {
	for _, state := range []State{{}, {Security: standard()}, {Fenced: true}} {
		if rendered := Render(state); strings.Contains(rendered, "30000") || strings.Contains(rendered, "published_") {
			t.Errorf("%+v:\n%s", state, rendered)
		}
	}
}

func TestIPv6SourcesAreRenderedAsIPv6Matches(t *testing.T) {
	rendered := Render(State{Security: standard()})
	for _, rule := range []string{"ip6 saddr 2001:db8:5::/48 tcp dport 22 accept", "ip6 saddr 2001:db8::7/128 tcp dport 30600 accept"} {
		if !strings.Contains(rendered, "\t\t"+rule+"\n") {
			t.Errorf("no %q", rule)
		}
	}
}

// The fenced drops are filtered after connection tracking, past the replies to the Server's own connections; before
// it, only the probe's datagram is taken.
func TestFencedPortsAreFilteredOnlyForConnectionsOpenedFromOutside(t *testing.T) {
	rendered := Render(State{Fenced: true})
	start := strings.Index(rendered, "chain protect_ports {")
	if start < 0 {
		t.Fatal("no protect_ports chain")
	}
	chain := rendered[start:]
	chain = chain[:strings.Index(chain, "\n\t}\n")]
	reply := strings.Index(chain, "ct direction reply accept")
	if !strings.Contains(chain, "type filter hook prerouting priority -160;") || reply < 0 ||
		reply > strings.Index(chain, "tcp dport { 80, 443") {
		t.Errorf("protect_ports:\n%s", chain)
	}
	if strings.Contains(rendered[:start], "dport { 80, 443") {
		t.Error("a fenced drop before connection tracking")
	}
}

func TestTheProbeIsLimitedPerSender(t *testing.T) {
	rendered := Render(State{})
	for _, rule := range []string{
		"update @probes4 { ip saddr limit rate 10/minute } log group 5182 drop",
		"update @probes6 { ip6 saddr limit rate 10/minute } log group 5182 drop",
		"set probes4 { type ipv4_addr; size 65536; flags dynamic,timeout; timeout 1m; }",
	} {
		if !strings.Contains(rendered, rule) {
			t.Errorf("no %q", rule)
		}
	}
	if strings.Contains(rendered, "@th,64,64 0x465050524f424531 limit rate") {
		t.Error("the probe is still limited for all senders at once")
	}
}

// The table drops no port for a service of its own: Fastploy's own ports are public (80, 443, UDP 51820) or listen on
// no public address. Before connection tracking only the probe's datagram is taken.
func TestTheTableKeepsNoPrivatePortsOfItsOwn(t *testing.T) {
	for _, state := range []State{{}, {Security: standard()}, {Fenced: true, Security: standard()}} {
		rendered := Render(state)
		chain := rendered[strings.Index(rendered, "chain protect_host {"):]
		chain = chain[:strings.Index(chain, "\n\t}\n")]
		for _, line := range strings.Split(chain, "\n")[2:] {
			if !strings.Contains(line, "udp dport 51820 @th,64,64 "+probeMagic) {
				t.Errorf("protect_host: %q", line)
			}
		}
		for _, port := range []string{"6443", "2379", "10250"} {
			if strings.Contains(rendered, port) {
				t.Errorf("the table names port %s", port)
			}
		}
	}
}

// Containers are trusted from the container subnet set, and only on their own veths: a packet from the internet with a
// container's source address is not.
func TestContainersAreTrustedOnlyFromTheContainerSubnetSetOnTheirVeths(t *testing.T) {
	for _, state := range []State{{}, {Security: standard()}} {
		rendered := Render(state)
		for _, statement := range []string{
			"\tset container_subnets { type ipv4_addr; flags interval; }\n",
			"flush set inet fastploy container_subnets\n",
			"add element inet fastploy container_subnets { 10.42.0.0/16 }\n",
		} {
			if !strings.Contains(rendered, statement) {
				t.Errorf("no %q", statement)
			}
		}
		if strings.Count(rendered, "ip saddr @container_subnets") != strings.Count(rendered, fromContainers) {
			t.Errorf("the container subnet set is trusted outside the containers' veths:\n%s", rendered)
		}
	}
	// The port protection trusts them, and the lockdown only to the Server's address in the container network.
	rendered := Render(State{Security: standard()})
	for _, accept := range []string{
		`iifname "fpc*" ip saddr @container_subnets accept`,
		`iifname "fpc*" ip saddr @container_subnets ip daddr @container_subnets accept`,
	} {
		if got := strings.Count(rendered, "\t\t"+accept+"\n"); got != 1 {
			t.Errorf("%q is in %d chains", accept, got)
		}
	}
}

// Every rendering holds the container network's chains: a container's packet from any source but its own is dropped
// before connection tracking, containers are masqueraded only off the mesh, and a hub forwards only its pairs.
func TestTheContainerNetworkChainsAreInEveryProfile(t *testing.T) {
	for _, state := range []State{{}, {Security: standard()}, {Fenced: true}} {
		rendered := Render(state)
		for _, rule := range []string{
			"type filter hook prerouting priority -300; policy accept;\n\t\tiifname \"fpc*\" meta nfproto ipv6 counter drop\n" +
				"\t\tiifname \"fpc*\" fib saddr . iif oif missing counter drop\n",
			"ip saddr 10.42.0.0/16 ip daddr != 10.42.0.0/16 oifname != \"wg0\" masquerade\n",
			"tcp flags syn / syn,rst tcp option maxseg size set rt mtu\n",
			"iifname \"wg0\" oifname \"wg0\" ip saddr . ip daddr @hub_forward accept\n\t\tiifname \"wg0\" oifname \"wg0\" counter drop\n",
			"iifname { \"docker0\", \"br-*\" } oifname \"fpc*\" counter drop\n",
			"flush set inet fastploy hub_forward\n",
		} {
			if !strings.Contains(rendered, rule) {
				t.Errorf("no %q in:\n%s", rule, rendered)
			}
		}
		if strings.Contains(rendered, "snat ip to") || strings.Contains(rendered, "add element inet fastploy hub_forward") {
			t.Errorf("a Server without a subnet or forwarding has a hairpin source or forwards:\n%s", rendered)
		}
	}
}

// The hairpin's packets take the subnet's first address, fp0's, and a hub's pairs fill hub_forward.
func TestTheSubnetGivesTheHairpinItsSourceAndTheForwardingFillsItsSet(t *testing.T) {
	rendered := Render(State{Network: Network{ContainerSubnet: "10.42.6.0/23", Forward: []v1.MeshForward{
		{From: "10.42.2.0/23", To: "10.42.8.0/23"}}}})
	for _, rule := range []string{
		"meta mark & 0x00004000 == 0x00004000 snat ip to 10.42.6.1\n",
		"add element inet fastploy hub_forward { 10.42.2.0/23 . 10.42.8.0/23 }\n",
	} {
		if !strings.Contains(rendered, rule) {
			t.Errorf("no %q in:\n%s", rule, rendered)
		}
	}
}

func TestANetworkOutsideTheContainerRangeOrNotIPv4IsRefused(t *testing.T) {
	for _, network := range []Network{
		{ContainerSubnet: "10.43.0.0/23"},
		{ContainerSubnet: "10.0.0.0/8"},
		{ContainerSubnet: "10.42.1.0/23"},
		{ContainerSubnet: "fd00::/64"},
		{Forward: []v1.MeshForward{{From: "10.42.2.0/23", To: "not a network"}}},
		{Forward: []v1.MeshForward{{From: "2001:db8::/64", To: "10.42.2.0/23"}}},
		{Address: "10.192.37.2/24"},
		{Address: "fd00::1"},
	} {
		if err := network.Validate(); err == nil {
			t.Errorf("%+v was accepted", network)
		}
	}
	if err := (Network{Address: "10.192.37.2", ContainerSubnet: "10.42.254.0/23", Forward: []v1.MeshForward{
		{From: "10.192.37.2/32", To: "10.192.37.3/32"}}}).Validate(); err != nil {
		t.Fatal(err)
	}
}

// A build on the registry's own Server reaches it on the Server's wg0 address from a container's veth, so the lockdown
// lets containers reach that address on the registry's port, and no other port of it.
func TestTheLockdownLetsContainersReachTheRegistryOnTheServersMeshAddress(t *testing.T) {
	if registryPort != registry.Port {
		t.Fatalf("the firewall opens port %d, the registry listens on %d", registryPort, registry.Port)
	}
	accept := `iifname "fpc*" ip saddr @container_subnets ip daddr 10.192.37.2 tcp dport 5000 accept`
	rendered := Render(State{Security: standard(), Network: Network{Address: "10.192.37.2"}})
	if got := strings.Count(rendered, "\t\t"+accept+"\n"); got != 1 {
		t.Errorf("%q is in %d chains:\n%s", accept, got, rendered)
	}
	for _, state := range []State{{Security: standard()}, {Network: Network{Address: "10.192.37.2"}}} {
		if strings.Contains(Render(state), "tcp dport 5000") {
			t.Errorf("%+v opens the registry's port without a lockdown and a mesh address", state)
		}
	}
}

func TestTheNetworkOfAMeshDocumentHoldsTheServersAddressWithoutItsPrefixLength(t *testing.T) {
	subnet := "10.42.2.0/23"
	network := NetworkOfMesh(v1.MeshSelf{Address: "10.192.37.2/24", ContainerSubnet: &subnet})
	if network.Address != "10.192.37.2" || network.ContainerSubnet != subnet {
		t.Errorf("got %+v", network)
	}
	if err := network.Validate(); err != nil {
		t.Fatal(err)
	}
}
