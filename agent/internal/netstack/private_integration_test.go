//go:build integration && linux

package netstack

import (
	"bufio"
	"context"
	"fmt"
	"net"
	"net/netip"
	"strings"
	"testing"
	"time"

	"github.com/miekg/dns"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

// These tests add the private addresses and the resolver to the three Servers of netstack_integration_test.go: the
// real table loaded with nft in each Server's namespace, the real conntrack cleanup, and the resolver listening on a
// Server's gateway.

const vip = "10.43.0.10"

// privateOn is Server s's private addresses, loaded in its namespace.
func (n *network) privateOn(s *server) *Private {
	return &Private{Directory: n.t.TempDir(), Subnet: s.stack.Subnet, Load: LoadRuleset(n.path(s.name)),
		List: ListTables(n.path(s.name)), Forget: ForgetUDP(n.path(s.name))}
}

// applyEverywhere applies the document with the private address's endpoints on every Server, every container of the
// network a Replica of web in production with no Traffic rule, so the rules let them all through.
func applyEverywhere(t *testing.T, n *network, revision string, privates []*Private, endpoints ...netip.Addr) {
	t.Helper()
	names := make([]string, len(endpoints))
	for index, endpoint := range endpoints {
		names[index] = endpoint.String()
	}
	isolation := v1.Isolation{Apps: []v1.TrafficRules{{App: "web", Environment: prod, Inbound: v1.TrafficAllowAll,
		Outbound: v1.TrafficAllowAll, Ports: []v1.OpenPort{}, ProxyPorts: []int{}}}, Members: []v1.Member{},
		Registry: []string{}}
	for _, address := range n.addresses {
		isolation.Members = append(isolation.Members, v1.Member{Address: address.String(), App: "web",
			Environment: prod, Role: v1.RoleApp})
	}
	for _, s := range n.servers {
		isolation.Hosts = append(isolation.Hosts, Gateway(netip.MustParsePrefix(s.subnet)).String())
	}
	for _, private := range privates {
		document := v1.NetConfig{Addresses: []v1.PrivateAddress{{Address: vip, App: "web", Environment: prod,
			Names: []string{"svc-web", "web"}, Endpoints: names}}, Isolation: isolation, Ports: []v1.PublicPort{}}
		if outcome := private.Execute(context.Background(), item(revision), &document); outcome.State != v1.ResultSucceeded {
			t.Fatalf("%s", outcome.Error)
		}
	}
}

// serveNamed answers, on TCP and UDP at address in the namespace, each line or datagram with name: a TCP connection
// stays open for as many lines as the client sends.
func serveNamed(t *testing.T, namespace, address, name string) {
	t.Helper()
	var listener net.Listener
	var packets net.PacketConn
	var err error
	inside(t, namespace, func() {
		if listener, err = net.Listen("tcp4", address); err == nil {
			packets, err = net.ListenPacket("udp4", address)
		}
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { listener.Close(); packets.Close() })
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			go func() {
				defer conn.Close()
				lines := bufio.NewScanner(conn)
				for lines.Scan() {
					fmt.Fprintln(conn, name)
				}
			}()
		}
	}()
	go func() {
		buffer := make([]byte, 64)
		for {
			_, from, err := packets.ReadFrom(buffer)
			if err != nil {
				return
			}
			_, _ = packets.WriteTo([]byte(name), from)
		}
	}()
}

// open connects to address from the namespace and answers a function that sends a line and reads the answer.
func open(t *testing.T, namespace, address string) (func() (string, error), func()) {
	t.Helper()
	var conn net.Conn
	var err error
	inside(t, namespace, func() { conn, err = net.DialTimeout("tcp4", address, 3*time.Second) })
	if err != nil {
		return func() (string, error) { return "", err }, func() {}
	}
	reader := bufio.NewReader(conn)
	return func() (string, error) {
		_ = conn.SetDeadline(time.Now().Add(3 * time.Second))
		if _, err := fmt.Fprintln(conn, "?"); err != nil {
			return "", err
		}
		line, err := reader.ReadString('\n')
		return strings.TrimSpace(line), err
	}, func() { conn.Close() }
}

func once(t *testing.T, namespace, address string) string {
	t.Helper()
	ask, done := open(t, namespace, address)
	defer done()
	answer, _ := ask()
	return answer
}

// A private address spreads over Replicas on three Servers, one of them behind the hub, from a container and from
// a process on the Server; with no endpoint left it is refused at once.
func TestIntegrationAPrivateAddressSpreadsOverReplicasOnThreeServers(t *testing.T) {
	n := newNetwork(t)
	var endpoints []netip.Addr
	var privates []*Private
	for _, name := range []string{"a", "b", "c"} {
		s := n.servers[name]
		namespace, address := n.container(s, "web-"+name, netip.Addr{})
		serveNamed(t, namespace, address.String()+":8080", name)
		endpoints = append(endpoints, address)
		privates = append(privates, n.privateOn(s))
	}
	client, _ := n.container(n.servers["b"], "client", netip.Addr{})
	applyEverywhere(t, n, "r1", privates, endpoints...)
	seen := map[string]bool{}
	eventually(t, 30*time.Second, func() bool {
		seen[once(t, client, vip+":8080")] = true
		return seen["a"] && seen["b"] && seen["c"]
	}, func() string { return fmt.Sprintf("the private address reached only %v", seen) })
	// A process on the Server, outside any container, reaches it too, on its own Server, directly and through the hub.
	fromHost := map[string]bool{}
	eventually(t, 30*time.Second, func() bool {
		fromHost[once(t, n.path("c"), vip+":8080")] = true
		return fromHost["a"] && fromHost["b"] && fromHost["c"]
	}, func() string { return fmt.Sprintf("a process on Server c reached only %v", fromHost) })
	applyEverywhere(t, n, "r2", privates)
	var err error
	inside(t, client, func() {
		var conn net.Conn
		if conn, err = net.DialTimeout("tcp4", vip+":8080", 3*time.Second); err == nil {
			conn.Close()
		}
	})
	if err == nil || !strings.Contains(err.Error(), "refused") {
		t.Fatalf("a private address without endpoints: %v", err)
	}
}

// An endpoint removed keeps its established TCP connections, new ones go to the others, and a UDP client that
// keeps its port reaches a live endpoint at once rather than the gone one.
func TestIntegrationRemovingAnEndpointKeepsTCPAndLeavesNoUDPBlackHole(t *testing.T) {
	n := newNetwork(t)
	nsA, a := n.container(n.servers["a"], "web-a", netip.Addr{})
	nsC, c := n.container(n.servers["c"], "web-c", netip.Addr{})
	serveNamed(t, nsA, a.String()+":8080", "a")
	serveNamed(t, nsC, c.String()+":8080", "c")
	client, _ := n.container(n.servers["b"], "client", netip.Addr{})
	privates := []*Private{n.privateOn(n.servers["a"]), n.privateOn(n.servers["b"]), n.privateOn(n.servers["c"])}
	applyEverywhere(t, n, "r1", privates, a)

	var ask func() (string, error)
	var done func()
	eventually(t, 30*time.Second, func() bool {
		ask, done = open(t, client, vip+":8080")
		if answer, _ := ask(); answer == "a" {
			return true
		}
		done()
		return false
	}, func() string { return "the private address did not reach a" })
	defer done()
	var datagram net.PacketConn
	var err error
	inside(t, client, func() { datagram, err = net.ListenPacket("udp4", ":0") })
	if err != nil {
		t.Fatal(err)
	}
	defer datagram.Close()
	exchange := func() string {
		_, _ = datagram.WriteTo([]byte("?"), net.UDPAddrFromAddrPort(netip.MustParseAddrPort(vip+":8080")))
		_ = datagram.SetReadDeadline(time.Now().Add(2 * time.Second))
		buffer := make([]byte, 8)
		read, _, _ := datagram.ReadFrom(buffer)
		return string(buffer[:read])
	}
	if answer := exchange(); answer != "a" {
		t.Fatalf("UDP reached %q, want a", answer)
	}

	applyEverywhere(t, n, "r2", privates, c)
	if answer, err := ask(); answer != "a" || err != nil {
		t.Fatalf("the established connection got %q, %v; want a", answer, err)
	}
	if answer := once(t, client, vip+":8080"); answer != "c" {
		t.Fatalf("a new connection reached %q, want c", answer)
	}
	if answer := exchange(); answer != "c" {
		t.Fatalf("the same UDP port reached %q after a left, want c", answer)
	}
}

// `nft flush ruleset` cuts the private addresses: the Agent loads its tables again, and only then.
func TestIntegrationFlushedTablesAreLoadedAgain(t *testing.T) {
	n := newNetwork(t)
	s := n.servers["a"]
	nsWeb, web := n.container(s, "web", netip.Addr{})
	serveNamed(t, nsWeb, web.String()+":8080", "web")
	nsClient, _ := n.container(s, "client", netip.Addr{})
	private := n.privateOn(s)
	loads, load := 0, private.Load
	private.Load = func(ctx context.Context, ruleset string) error {
		loads++
		return load(ctx, ruleset)
	}
	applyEverywhere(t, n, "r1", []*Private{private}, web)
	reaches := func() bool {
		reached := false
		inside(t, nsClient, func() {
			if connection, err := net.DialTimeout("tcp4", vip+":8080", time.Second); err == nil {
				reached = true
				_ = connection.Close()
			}
		})
		return reached
	}
	if !reaches() {
		t.Fatal("the private address does not answer")
	}
	if err := private.keep(t.Context()); err != nil || loads != 1 {
		t.Fatalf("tables that are live were loaded %d times: %v", loads, err)
	}
	if _, err := nft(t.Context(), n.path(s.name), "", "flush", "ruleset"); err != nil {
		t.Fatal(err)
	}
	if reaches() {
		t.Fatal("the private address answers without its table, so this proves nothing")
	}
	if err := private.keep(t.Context()); err != nil || !reaches() {
		t.Fatalf("the private address does not answer after the repair: %v", err)
	}
}

// The resolver on Server a's gateway answers its containers with their own Environment's names, which connect
// through the private address; a preview gets NXDOMAIN for production's names, and other names are forwarded.
func TestIntegrationTheResolverAnswersEachContainerWithItsEnvironment(t *testing.T) {
	n := newNetwork(t)
	s := n.servers["a"]
	nsWeb, web := n.container(s, "web", netip.Addr{})
	serveNamed(t, nsWeb, web.String()+":8080", "web")
	nsProd, prodAddress := n.container(s, "client", netip.Addr{})
	nsPreview, previewAddress := n.container(s, "preview", netip.Addr{})
	private := n.privateOn(s)
	applyEverywhere(t, n, "r1", []*Private{private}, web)
	forwarder, _ := upstream(t)
	environments := map[netip.Addr]string{prodAddress: prod, previewAddress: preview, web: prod}
	resolver := &Resolver{Lookup: private.Lookup, Subnet: s.stack.Subnet, Upstreams: func() []string { return []string{forwarder} },
		Environment: func(address netip.Addr) (string, bool) {
			environment, ok := environments[address]
			return environment, ok
		}}
	subnet, _ := s.stack.Subnet()
	var servers []*dns.Server
	var err error
	inside(t, n.path("a"), func() { servers, err = resolver.listen(context.Background(), Gateway(subnet)) })
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		for _, server := range servers {
			_ = server.Shutdown()
		}
	})
	at := Gateway(subnet).String() + ":53"
	query := func(namespace, name, network string) (*dns.Msg, error) {
		message := new(dns.Msg)
		message.SetQuestion(name, dns.TypeA)
		var answer *dns.Msg
		var err error
		inside(t, namespace, func() {
			answer, _, err = (&dns.Client{Net: network, Timeout: 2 * time.Second}).Exchange(message, at)
		})
		return answer, err
	}
	for _, network := range []string{"udp", "tcp"} {
		answer, err := query(nsProd, "web.", network)
		if err != nil || len(answer.Answer) != 1 || answer.Answer[0].(*dns.A).A.String() != vip {
			t.Fatalf("web over %s: %v, %v", network, answer, err)
		}
	}
	if answer, err := query(nsPreview, "web.", "udp"); err != nil || answer.Rcode != dns.RcodeNameError {
		t.Fatalf("the preview asking web: %v, %v", answer, err)
	}
	// The answer connects: web's private address reaches web.
	if answer := once(t, nsProd, vip+":8080"); answer != "web" {
		t.Fatalf("web's private address reached %q", answer)
	}
	if answer, err := query(nsPreview, "example.com.", "udp"); err != nil || len(answer.Answer) != 1 ||
		answer.Answer[0].(*dns.A).A.String() != "192.0.2.7" {
		t.Fatalf("example.com, forwarded: %v, %v", answer, err)
	}
}
