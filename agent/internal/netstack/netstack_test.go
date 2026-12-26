package netstack

import (
	"context"
	"errors"
	"net"
	"net/netip"
	"slices"
	"strings"
	"testing"

	"github.com/fastploy/fastploy/agent/internal/mesh"
	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

func TestTheSubnetsFirstTwoAddressesAreFp0s(t *testing.T) {
	subnet := netip.MustParsePrefix("10.42.6.0/23")
	if Gateway(subnet) != netip.MustParseAddr("10.42.6.1") || ProxySource(subnet) != netip.MustParseAddr("10.42.6.2") {
		t.Fatalf("gateway %s, proxy source %s", Gateway(subnet), ProxySource(subnet))
	}
}

func TestAllocateKeepsAFreePreferredAddressAndOtherwiseTakesTheNextFree(t *testing.T) {
	subnet := netip.MustParsePrefix("10.42.6.0/23")
	address := netip.MustParseAddr
	used := map[netip.Addr]bool{address("10.42.6.3"): true, address("10.42.6.5"): true}
	named := map[netip.Addr]bool{address("10.42.6.5"): true, address("10.42.6.20"): true, address("10.42.6.21"): true}
	for _, test := range []struct {
		name      string
		preferred netip.Addr
		previous  netip.Addr
		want      string
	}{
		{"no preference", netip.Addr{}, netip.Addr{}, "10.42.6.4"},
		{"a free preference", address("10.42.7.9"), netip.Addr{}, "10.42.7.9"},
		{"a preference another container holds", address("10.42.6.5"), netip.Addr{}, "10.42.6.4"},
		{"a preference in another Server's subnet", address("10.42.8.9"), netip.Addr{}, "10.42.6.4"},
		{"fp0's gateway", address("10.42.6.1"), netip.Addr{}, "10.42.6.4"},
		{"fp0's proxy source", address("10.42.6.2"), netip.Addr{}, "10.42.6.4"},
		{"the subnet's last address", address("10.42.7.255"), netip.Addr{}, "10.42.6.4"},
		{"the middle of the /23", address("10.42.6.255"), netip.Addr{}, "10.42.6.255"},
		{"a free preference after another address", address("10.42.6.4"), address("10.42.6.9"), "10.42.6.4"},
		{"the next after a given address, though a lower one is free", netip.Addr{}, address("10.42.6.9"), "10.42.6.10"},
		{"the next after a given address is held", netip.Addr{}, address("10.42.6.4"), "10.42.6.6"},
		{"the next ones are still named by the document", netip.Addr{}, address("10.42.6.19"), "10.42.6.22"},
		{"a free preference the document names", address("10.42.6.20"), netip.Addr{}, "10.42.6.20"},
		{"the subnet's end", netip.Addr{}, address("10.42.7.254"), "10.42.6.4"},
		{"a given address of another subnet", netip.Addr{}, address("10.42.8.9"), "10.42.6.4"},
	} {
		got, err := Allocate(subnet, used, named, test.preferred, test.previous)
		if err != nil || got != address(test.want) {
			t.Errorf("%s: %s, %v; want %s", test.name, got, err, test.want)
		}
	}
}

func TestAFullSubnetGivesNoAddress(t *testing.T) {
	subnet := netip.MustParsePrefix("10.42.6.0/29")
	used := map[netip.Addr]bool{}
	for address := netip.MustParseAddr("10.42.6.3"); address.Compare(netip.MustParseAddr("10.42.6.7")) < 0; address = address.Next() {
		used[address] = true
	}
	if _, err := Allocate(subnet, used, nil, netip.Addr{}, netip.MustParseAddr("10.42.6.4")); !errors.Is(err, ErrFull) {
		t.Fatalf("a full subnet answered %v", err)
	}
	if _, err := Allocate(netip.MustParsePrefix("10.42.6.0/30"), nil, nil, netip.Addr{}, netip.Addr{}); !errors.Is(err, ErrFull) {
		t.Fatalf("a subnet without a container address answered %v", err)
	}
	left := netip.MustParseAddr("10.42.6.5")
	delete(used, left)
	if got, err := Allocate(subnet, used, map[netip.Addr]bool{left: true}, netip.Addr{}, netip.Addr{}); err != nil || got != left {
		t.Fatalf("the only address left, which the document names, was not given: %s, %v", got, err)
	}
	if _, err := Allocate(netip.Prefix{}, nil, nil, netip.Addr{}, netip.Addr{}); err == nil {
		t.Fatal("no subnet gave an address")
	}
}

func TestEveryReplicaIDGivesAValidDistinctInterfaceName(t *testing.T) {
	long := strings.Repeat("r", 63)
	names := []string{HostName("r-web1"), HostName("r-web2"), HostName(long)}
	for _, name := range names {
		if len(name) != 15 || !strings.HasPrefix(name, HostPrefix) {
			t.Errorf("%q is not fpc and 12 hex digits", name)
		}
	}
	if names[0] == names[1] || names[1] == names[2] || HostName("r-web1") != names[0] {
		t.Fatalf("names %v", names)
	}
}

func TestTheSubnetIsTheAppliedMeshDocuments(t *testing.T) {
	paths := mesh.PathsIn(t.TempDir())
	if subnet, err := SubnetOf(paths); err != nil || subnet.IsValid() {
		t.Fatalf("before a document: %s, %v", subnet, err)
	}
	document := v1.MeshConfig{Self: v1.MeshSelf{Address: "10.192.37.2/24", ListenPort: 51820, Forward: []v1.MeshForward{}},
		Peers: []v1.MeshPeer{}}
	if err := mesh.SaveState(paths, mesh.State{Revision: "sha256:1", Document: document}); err != nil {
		t.Fatal(err)
	}
	if subnet, err := SubnetOf(paths); err != nil || subnet.IsValid() {
		t.Fatalf("a document without a subnet: %s, %v", subnet, err)
	}
	subnet := "10.42.4.0/23"
	document.Self.ContainerSubnet = &subnet
	if err := mesh.SaveState(paths, mesh.State{Revision: "sha256:2", Document: document}); err != nil {
		t.Fatal(err)
	}
	if got, err := SubnetOf(paths); err != nil || got != netip.MustParsePrefix(subnet) {
		t.Fatalf("got %s, %v", got, err)
	}
}

// iptables is a fake iptables: its chains' rules, as -S prints them, and whether FORWARD's policy drops.
type iptables struct {
	chains map[string][]string
	ran    []string
}

func (f *iptables) run(_ context.Context, name string, args ...string) ([]byte, error) {
	f.ran = append(f.ran, name+" "+strings.Join(args, " "))
	if name != "iptables" || len(args) < 3 || args[0] != "-w" {
		return nil, errors.New("unexpected command")
	}
	operation, chain := args[1], args[2]
	rules, exists := f.chains[chain]
	if !exists {
		return nil, errors.New("iptables: No chain/target/match by that name.")
	}
	switch operation {
	case "-S":
		return []byte(strings.Join(rules, "\n")), nil
	case "-C":
		if slices.Contains(rules, strings.Join(args[3:], " ")) {
			return nil, nil
		}
		return nil, errors.New("iptables: Bad rule")
	case "-I":
		f.chains[chain] = append([]string{strings.Join(args[4:], " ")}, rules...)
		return nil, nil
	case "-D":
		rule := strings.Join(args[3:], " ")
		index := slices.Index(rules, rule)
		if index < 0 {
			return nil, errors.New("iptables: Bad rule")
		}
		f.chains[chain] = slices.Delete(rules, index, index+1)
		return nil, nil
	}
	return nil, errors.New("unexpected operation")
}

func TestFastploysAcceptsGoFirstInDockerUserAndAreAddedAgainAfterDockerRewritesIt(t *testing.T) {
	fake := &iptables{chains: map[string][]string{"FORWARD": {"-P FORWARD DROP"}, "DOCKER-USER": {"-A DOCKER-USER -j RETURN"}}}
	docker := Docker{Run: fake.run}
	if added, err := docker.Ensure(context.Background()); err != nil || added != 3 {
		t.Fatalf("added %d: %v", added, err)
	}
	user := fake.chains["DOCKER-USER"]
	if len(user) != 4 || user[3] != "-A DOCKER-USER -j RETURN" || !slices.Contains(user, "-i fpc+ -m comment --comment fastploy -j ACCEPT") ||
		!slices.Contains(user, "-i wg0 -o wg0 -m comment --comment fastploy -j ACCEPT") {
		t.Fatalf("DOCKER-USER holds %v", user)
	}
	if len(fake.chains["FORWARD"]) != 1 {
		t.Fatalf("FORWARD was changed: %v", fake.chains["FORWARD"])
	}
	if added, err := docker.Ensure(context.Background()); err != nil || added != 0 {
		t.Fatalf("a second pass added %d: %v", added, err)
	}
	// Docker restarted and flushed its chain.
	fake.chains["DOCKER-USER"] = []string{"-A DOCKER-USER -j RETURN"}
	if added, err := docker.Ensure(context.Background()); err != nil || added != 3 {
		t.Fatalf("after Docker's rewrite, added %d: %v", added, err)
	}
	docker.Remove(context.Background())
	if user := fake.chains["DOCKER-USER"]; len(user) != 1 {
		t.Fatalf("after removing, DOCKER-USER holds %v", user)
	}
}

func TestWithoutDockerUserTheAcceptsGoToAForwardChainThatDrops(t *testing.T) {
	fake := &iptables{chains: map[string][]string{"FORWARD": {"-P FORWARD DROP"}}}
	if added, err := (Docker{Run: fake.run}).Ensure(context.Background()); err != nil || added != 3 || len(fake.chains["FORWARD"]) != 4 {
		t.Fatalf("added %d, FORWARD holds %v: %v", added, fake.chains["FORWARD"], err)
	}
	accepting := &iptables{chains: map[string][]string{"FORWARD": {"-P FORWARD ACCEPT"}}}
	if added, err := (Docker{Run: accepting.run}).Ensure(context.Background()); err != nil || added != 0 ||
		len(accepting.chains["FORWARD"]) != 1 {
		t.Fatalf("a FORWARD chain that accepts got %d rules: %v", added, err)
	}
	none := &iptables{chains: map[string][]string{}}
	if added, err := (Docker{Run: none.run}).Ensure(context.Background()); err != nil || added != 0 {
		t.Fatalf("a Server without iptables: %d, %v", added, err)
	}
}

// udev replaces a new link's random MAC, so each veth is made with fixed ones: locally administered, unicast, the
// same for an ID on every run, and different between its ends and between containers.
func TestEachVethEndHasItsOwnLocallyAdministeredMAC(t *testing.T) {
	host, container := MACs("r-web1")
	other, _ := MACs("r-web2")
	again, _ := MACs("r-web1")
	for _, mac := range []net.HardwareAddr{host, container, other} {
		if len(mac) != 6 || mac[0]&0x02 == 0 || mac[0]&0x01 != 0 {
			t.Fatalf("%s is not a locally administered unicast address", mac)
		}
	}
	if host.String() == container.String() || host.String() == other.String() || again.String() != host.String() {
		t.Fatalf("host %s, container %s, another container %s, again %s", host, container, other, again)
	}
}
