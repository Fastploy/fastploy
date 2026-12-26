//go:build integration && linux

// These tests build three Servers in network namespaces, joined by kernel WireGuard on a 1,340-byte underlay, with
// the hub forwarding between the two others, and attach containers on each with the Stack. Each Server runs the real
// firewall table and the real mesh, as the Agent does. They need root, ip, nft and the wireguard module, so
// they run in a throwaway Incus guest on the test bed (the go-integration job).
package netstack

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/netip"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/unix"
	"golang.zx2c4.com/wireguard/wgctrl"
	"golang.zx2c4.com/wireguard/wgctrl/wgtypes"

	"github.com/fastploy/fastploy/agent/internal/firewall"
	"github.com/fastploy/fastploy/agent/internal/mesh"
	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

// server is one Server of the topology: its underlay and mesh addresses, its container subnet, and its Stack.
type server struct {
	name     string
	underlay string
	mesh     string
	subnet   string
	key      wgtypes.Key
	stack    *Stack
}

type network struct {
	t       *testing.T
	prefix  string
	servers map[string]*server
	// addresses are every container's, in the order they were attached.
	addresses []netip.Addr
}

// internet is the address on the underlay that stands for the internet.
const internet = "192.0.2.100"

func (n *network) ns(name string) string { return n.prefix + "-" + name }

func (n *network) path(name string) string { return "/var/run/netns/" + n.ns(name) }

func (n *network) run(name string, args ...string) string {
	n.t.Helper()
	output, err := exec.Command(name, args...).CombinedOutput()
	if err != nil {
		n.t.Fatalf("%s %s: %v\n%s", name, strings.Join(args, " "), err, output)
	}
	return string(output)
}

func (n *network) in(ns string, args ...string) string {
	n.t.Helper()
	return n.run("ip", append([]string{"netns", "exec", n.ns(ns)}, args...)...)
}

func (n *network) namespace(name string) {
	n.run("ip", "netns", "add", n.ns(name))
	n.t.Cleanup(func() { _ = exec.Command("ip", "netns", "delete", n.ns(name)).Run() })
	n.run("ip", "-n", n.ns(name), "link", "set", "lo", "up")
}

// inside runs fn on a thread switched into the namespace: sockets it opens stay there.
func inside(t *testing.T, path string, fn func()) {
	t.Helper()
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	origin, err := os.Open("/proc/thread-self/ns/net")
	if err != nil {
		t.Fatal(err)
	}
	defer origin.Close()
	target, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer target.Close()
	if err := unix.Setns(int(target.Fd()), unix.CLONE_NEWNET); err != nil {
		t.Fatal(err)
	}
	defer func() {
		if err := unix.Setns(int(origin.Fd()), unix.CLONE_NEWNET); err != nil {
			panic(err)
		}
	}()
	fn()
}

// newNetwork builds the underlay (a bridge in its own namespace, at the smallest MTU the mesh must work on), the
// internet on it, and three Servers: a is the hub, b and c reach each other only through it.
func newNetwork(t *testing.T) *network {
	for _, tool := range []string{"ip", "nft"} {
		if _, err := exec.LookPath(tool); err != nil {
			t.Fatalf("%s is missing", tool)
		}
	}
	n := &network{t: t, prefix: fmt.Sprintf("ns%d", os.Getpid()%10000), servers: map[string]*server{}}
	n.namespace("underlay")
	n.run("ip", "-n", n.ns("underlay"), "link", "add", "br0", "mtu", "1340", "type", "bridge")
	n.run("ip", "-n", n.ns("underlay"), "link", "set", "br0", "up")
	n.attach("inet", internet)
	for index, name := range []string{"a", "b", "c"} {
		key, err := wgtypes.GeneratePrivateKey()
		if err != nil {
			t.Fatal(err)
		}
		s := &server{name: name, underlay: fmt.Sprintf("192.0.2.%d", index+1), mesh: fmt.Sprintf("10.192.37.%d", index+1),
			subnet: fmt.Sprintf("10.42.%d.0/23", 2*index), key: key}
		subnet := netip.MustParsePrefix(s.subnet)
		s.stack = &Stack{Host: n.path(name), Subnet: func() (netip.Prefix, error) { return subnet, nil }}
		n.servers[name] = s
		n.attach(name, s.underlay)
		n.in(name, "sysctl", "-qw", "net.ipv4.ip_forward=1")
	}
	for _, s := range n.servers {
		n.bringUp(s)
	}
	return n
}

// attach puts a namespace on the underlay's bridge at address.
func (n *network) attach(name, address string) {
	n.namespace(name)
	host, peer := n.prefix+"h"+name, n.prefix+"p"+name
	n.run("ip", "link", "add", host, "mtu", "1340", "type", "veth", "peer", "name", peer, "mtu", "1340")
	n.run("ip", "link", "set", host, "netns", n.ns("underlay"))
	n.run("ip", "-n", n.ns("underlay"), "link", "set", host, "master", "br0", "up")
	n.run("ip", "link", "set", peer, "netns", n.ns(name), "name", "eth0")
	n.run("ip", "-n", n.ns(name), "address", "add", address+"/24", "dev", "eth0")
	n.run("ip", "-n", n.ns(name), "link", "set", "eth0", "up")
}

// document is the mesh document the planner writes for s: a hub peers with both others and forwards between them, the
// others peer with the hub only and reach each other through it.
func (n *network) document(s *server) v1.MeshConfig {
	subnet := s.subnet
	document := v1.MeshConfig{Self: v1.MeshSelf{Address: s.mesh + "/24", ListenPort: mesh.ListenPort,
		ContainerSubnet: &subnet, Forward: []v1.MeshForward{}}, Peers: []v1.MeshPeer{}}
	keepalive := 25
	peer := func(other *server, allowed ...string) v1.MeshPeer {
		endpoint := other.underlay + ":51820"
		return v1.MeshPeer{Server: other.name, PublicKey: other.key.PublicKey().String(), Path: mesh.PathDirect,
			Endpoint: &endpoint, AllowedIPs: allowed, Keepalive: &keepalive}
	}
	a, b, c := n.servers["a"], n.servers["b"], n.servers["c"]
	switch s.name {
	case "a":
		document.Peers = append(document.Peers, peer(b, b.mesh+"/32", b.subnet), peer(c, c.mesh+"/32", c.subnet))
		for _, pair := range [][2]*server{{b, c}, {c, b}} {
			document.Self.Forward = append(document.Self.Forward,
				v1.MeshForward{From: pair[0].mesh + "/32", To: pair[1].mesh + "/32"},
				v1.MeshForward{From: pair[0].subnet, To: pair[1].subnet})
		}
	default:
		other := b
		if s.name == "b" {
			other = c
		}
		hub := "a"
		document.Peers = append(document.Peers, peer(a, a.mesh+"/32", a.subnet, other.mesh+"/32", other.subnet),
			v1.MeshPeer{Server: other.name, PublicKey: other.key.PublicKey().String(), Path: mesh.PathHub, Via: &hub,
				AllowedIPs: []string{}})
	}
	return document
}

// bringUp applies s's mesh document with the real mesh, whose firewall is the real table loaded in s's namespace.
func (n *network) bringUp(s *server) {
	var client *wgctrl.Client
	var err error
	inside(n.t, n.path(s.name), func() { client, err = wgctrl.New() })
	if err != nil {
		n.t.Fatal(err)
	}
	n.t.Cleanup(func() { client.Close() })
	paths := mesh.PathsIn(filepath.Join(n.t.TempDir(), s.name))
	if err := os.MkdirAll(paths.Directory, 0o700); err != nil {
		n.t.Fatal(err)
	}
	if err := os.WriteFile(paths.Key, []byte(s.key.String()+"\n"), 0o600); err != nil {
		n.t.Fatal(err)
	}
	ns := n.ns(s.name)
	wg0 := &mesh.Mesh{Paths: paths, System: mesh.System{
		WireGuard: client,
		Link: mesh.IPLink{Run: func(ctx context.Context, _ string, args ...string) ([]byte, error) {
			return exec.CommandContext(ctx, "ip", append([]string{"-n", ns}, args...)...).CombinedOutput()
		}},
		Ping: func(context.Context, netip.Addr, time.Duration) (time.Duration, error) {
			return 0, errors.New("no trials here")
		},
		SetNetwork: func(ctx context.Context, network firewall.Network) error {
			return n.loadTable(ctx, s.name, firewall.State{Network: network})
		},
		Now: time.Now,
	}}
	if _, err := wg0.Apply(context.Background(), "sha256:1", n.document(s)); err != nil {
		n.t.Fatal(err)
	}
}

func (n *network) loadTable(ctx context.Context, name string, state firewall.State) error {
	command := exec.CommandContext(ctx, "ip", "netns", "exec", n.ns(name), "nft", "-f", "-")
	command.Stdin = strings.NewReader(firewall.Render(state))
	if output, err := command.CombinedOutput(); err != nil {
		return fmt.Errorf("%w: %s", err, output)
	}
	return nil
}

// container makes a container's namespace on Server s and attaches it, answering its namespace and address.
func (n *network) container(s *server, id string, preferred netip.Addr) (string, netip.Addr) {
	n.t.Helper()
	name := s.name + "-" + id
	n.namespace(name)
	address, err := s.stack.Attach(context.Background(), id, n.path(name), preferred)
	if err != nil {
		n.t.Fatal(err)
	}
	n.addresses = append(n.addresses, address)
	return n.path(name), address
}

// listen opens a TCP listener in the namespace; each connection it accepts is answered with the address it came from,
// after reading whatever the client sends.
func listen(t *testing.T, namespace, address string) net.Listener {
	t.Helper()
	var listener net.Listener
	var err error
	inside(t, namespace, func() { listener, err = net.Listen("tcp4", address) })
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { listener.Close() })
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			go func() {
				defer conn.Close()
				_ = conn.(*net.TCPConn).SetReadDeadline(time.Now().Add(10 * time.Second))
				received, _ := io.Copy(io.Discard, conn)
				fmt.Fprintf(conn, "%s %d", conn.RemoteAddr().(*net.TCPAddr).IP, received)
			}()
		}
	}()
	return listener
}

// dial connects from the namespace, sends payload, and answers what the listener saw: the source address and the
// bytes it received.
func dial(t *testing.T, namespace, address string, payload []byte) (string, error) {
	t.Helper()
	var conn net.Conn
	var err error
	inside(t, namespace, func() { conn, err = net.DialTimeout("tcp4", address, 3*time.Second) })
	if err != nil {
		return "", err
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(10 * time.Second))
	if _, err := conn.Write(payload); err != nil {
		return "", err
	}
	_ = conn.(*net.TCPConn).CloseWrite()
	answer, err := io.ReadAll(conn)
	return string(answer), err
}

// eventually retries done until it holds and fails with what() once within has passed: the first
// packet through the hub waits for two WireGuard handshakes.
func eventually(t *testing.T, within time.Duration, done func() bool, what func() string) {
	t.Helper()
	ticker := time.NewTicker(200 * time.Millisecond)
	defer ticker.Stop()
	deadline := time.After(within)
	for !done() {
		select {
		case <-ticker.C:
		case <-deadline:
			t.Fatal(what())
		}
	}
}

func TestIntegrationContainersReachEachOtherAcrossServersWithTheirOwnAddresses(t *testing.T) {
	n := newNetwork(t)
	nsA, a := n.container(n.servers["a"], "r-a", netip.Addr{})
	nsB, b := n.container(n.servers["b"], "r-b", netip.Addr{})
	nsC, c := n.container(n.servers["c"], "r-c", netip.Addr{})
	nsA2, a2 := n.container(n.servers["a"], "r-a2", netip.Addr{})
	if a != netip.MustParseAddr("10.42.0.3") || b != netip.MustParseAddr("10.42.2.3") || c != netip.MustParseAddr("10.42.4.3") ||
		a2 != netip.MustParseAddr("10.42.0.4") {
		t.Fatalf("addresses %s, %s, %s, %s", a, b, c, a2)
	}
	for _, target := range []struct {
		namespace string
		address   netip.Addr
	}{{nsA, a}, {nsB, b}, {nsC, c}, {nsA2, a2}} {
		listen(t, target.namespace, target.address.String()+":8080")
	}
	// b and c reach each other through the hub, so their packets cross wg0 twice; a megabyte proves the MSS and the
	// MTU hold on the 1,340-byte underlay. Two containers on one Server reach each other through its host.
	payload := bytes.Repeat([]byte("x"), 1<<20)
	for _, pair := range []struct {
		from   string
		source netip.Addr
		to     netip.Addr
	}{{nsB, b, c}, {nsC, c, b}, {nsA, a, b}, {nsB, b, a}, {nsA, a, a2}, {nsA2, a2, a}} {
		var answer string
		var err error
		want := fmt.Sprintf("%s %d", pair.source, len(payload))
		eventually(t, 15*time.Second, func() bool {
			answer, err = dial(t, pair.from, pair.to.String()+":8080", payload)
			return err == nil && answer == want
		}, func() string {
			return fmt.Sprintf("%s → %s: %q, %v; want %q", pair.source, pair.to, answer, err, want)
		})
	}
}

// As under Docker, a process that is not root listens on port 80 in a container: an App's image that runs as a user
// crashed with EACCES on the port its Domain targets.
func TestIntegrationAContainerLetsAnyUserListenOnLowPorts(t *testing.T) {
	n := newNetwork(t)
	namespace, _ := n.container(n.servers["a"], "r-low", netip.Addr{})
	var value []byte
	var err error
	inside(t, namespace, func() { value, err = os.ReadFile(unprivilegedPortStart) })
	if err != nil || strings.TrimSpace(string(value)) != "0" {
		t.Fatalf("ip_unprivileged_port_start %q: %v", value, err)
	}
}

func TestIntegrationAFullSizePacketCrossesTheHubUnfragmented(t *testing.T) {
	n := newNetwork(t)
	nsB, _ := n.container(n.servers["b"], "r-b", netip.Addr{})
	nsC, c := n.container(n.servers["c"], "r-c", netip.Addr{})
	var receiver *net.UDPConn
	var err error
	inside(t, nsC, func() { receiver, err = net.ListenUDP("udp4", &net.UDPAddr{IP: c.AsSlice(), Port: 9000}) })
	if err != nil {
		t.Fatal(err)
	}
	defer receiver.Close()
	var sender *net.UDPConn
	inside(t, nsB, func() { sender, err = net.DialUDP("udp4", nil, &net.UDPAddr{IP: c.AsSlice(), Port: 9000}) })
	if err != nil {
		t.Fatal(err)
	}
	defer sender.Close()
	raw, err := sender.SyscallConn()
	if err != nil {
		t.Fatal(err)
	}
	// Don't fragment: a datagram that does not fit is refused, not split.
	_ = raw.Control(func(fd uintptr) {
		err = unix.SetsockoptInt(int(fd), unix.IPPROTO_IP, unix.IP_MTU_DISCOVER, unix.IP_PMTUDISC_DO)
	})
	if err != nil {
		t.Fatal(err)
	}
	datagram := bytes.Repeat([]byte("m"), MTU-28)
	buffer := make([]byte, 2*MTU)
	for attempt := range 20 {
		if _, err := sender.Write(datagram); err != nil {
			t.Fatalf("a %d-byte packet was refused: %v", MTU, err)
		}
		_ = receiver.SetReadDeadline(time.Now().Add(500 * time.Millisecond))
		if size, _, err := receiver.ReadFromUDP(buffer); err == nil {
			if size != len(datagram) {
				t.Fatalf("received %d bytes of %d", size, len(datagram))
			}
			return
		}
		t.Logf("attempt %d: nothing yet", attempt)
	}
	t.Fatalf("no %d-byte packet crossed the hub", MTU)
}

func TestIntegrationASpoofedSourceIsDropped(t *testing.T) {
	n := newNetwork(t)
	nsB, b := n.container(n.servers["b"], "r-b", netip.Addr{})
	_, other := n.container(n.servers["b"], "r-b2", netip.Addr{})
	nsC, c := n.container(n.servers["c"], "r-c", netip.Addr{})
	var receiver *net.UDPConn
	var err error
	inside(t, nsC, func() { receiver, err = net.ListenUDP("udp4", &net.UDPAddr{IP: c.AsSlice(), Port: 9000}) })
	if err != nil {
		t.Fatal(err)
	}
	defer receiver.Close()
	// The container takes another container's address and one of its subnet no container holds, and sends from each.
	unused := netip.MustParseAddr("10.42.2.200")
	for _, address := range []netip.Addr{other, unused} {
		n.in("b-r-b", "ip", "address", "add", address.String()+"/32", "dev", "eth0")
	}
	send := func(from netip.Addr) string {
		var conn *net.UDPConn
		inside(t, nsB, func() {
			conn, err = net.DialUDP("udp4", &net.UDPAddr{IP: from.AsSlice()}, &net.UDPAddr{IP: c.AsSlice(), Port: 9000})
		})
		if err != nil {
			t.Fatal(err)
		}
		defer conn.Close()
		buffer := make([]byte, 64)
		for range 10 {
			_, _ = conn.Write([]byte(from.String()))
			_ = receiver.SetReadDeadline(time.Now().Add(300 * time.Millisecond))
			if size, _, err := receiver.ReadFromUDP(buffer); err == nil {
				return string(buffer[:size])
			}
		}
		return ""
	}
	if got := send(b); got != b.String() {
		t.Fatalf("the container's own address did not arrive: %q", got)
	}
	for _, spoofed := range []netip.Addr{other, unused} {
		if got := send(spoofed); got != "" {
			t.Fatalf("a packet from %s, which is not the container's, arrived: %q", spoofed, got)
		}
	}
}

func TestIntegrationTheInternetSeesTheServerOnlyWhenTrafficLeavesTheCompute(t *testing.T) {
	n := newNetwork(t)
	nsB, _ := n.container(n.servers["b"], "r-b", netip.Addr{})
	listen(t, n.path("inet"), internet+":8080")
	if answer, err := dial(t, nsB, internet+":8080", []byte("hello")); err != nil || answer != n.servers["b"].underlay+" 5" {
		t.Fatalf("the internet saw %q, %v; want the Server's own address", answer, err)
	}
	// Nothing outside the Server reaches a container but over wg0, even with a route to it.
	nsA, a := n.container(n.servers["a"], "r-a", netip.Addr{})
	listen(t, nsA, a.String()+":8080")
	n.in("inet", "ip", "route", "add", "10.42.0.0/16", "via", n.servers["a"].underlay)
	if answer, err := dial(t, n.path("inet"), a.String()+":8080", []byte("x")); err == nil {
		t.Fatalf("the internet reached a container: %q", answer)
	}
}

func TestIntegrationAContainerReachesItselfThroughAVirtualAddress(t *testing.T) {
	n := newNetwork(t)
	nsA, a := n.container(n.servers["a"], "r-a", netip.Addr{})
	listen(t, nsA, a.String()+":8080")
	// A virtual address as the network document makes one: translated to the container, and marked, since it may be
	// the sender.
	rule := fmt.Sprintf(`table ip hairpin {
	chain prerouting {
		type nat hook prerouting priority dstnat; policy accept;
		ip daddr 10.43.0.10 tcp dport 80 meta mark set meta mark | 0x%x dnat to %s:8080
	}
}
`, firewall.HairpinMark, a)
	command := exec.Command("ip", "netns", "exec", n.ns("a"), "nft", "-f", "-")
	command.Stdin = strings.NewReader(rule)
	if output, err := command.CombinedOutput(); err != nil {
		t.Fatalf("%v: %s", err, output)
	}
	gateway := Gateway(netip.MustParsePrefix(n.servers["a"].subnet))
	if answer, err := dial(t, nsA, "10.43.0.10:80", []byte("self")); err != nil || answer != gateway.String()+" 4" {
		t.Fatalf("the container reaching itself got %q, %v; want it to come from %s", answer, err, gateway)
	}
}

func TestIntegrationDockersBridgesDoNotReachFastploysContainers(t *testing.T) {
	n := newNetwork(t)
	nsA, a := n.container(n.servers["a"], "r-a", netip.Addr{})
	listen(t, nsA, a.String()+":8080")
	n.in("a", "ip", "link", "add", "docker0", "type", "bridge")
	n.in("a", "ip", "address", "add", "172.17.0.1/16", "dev", "docker0")
	n.in("a", "ip", "link", "set", "docker0", "up")
	n.namespace("docker")
	n.run("ip", "link", "add", n.prefix+"dk", "type", "veth", "peer", "name", n.prefix+"dp")
	n.run("ip", "link", "set", n.prefix+"dk", "netns", n.ns("a"))
	n.in("a", "ip", "link", "set", n.prefix+"dk", "master", "docker0", "up")
	n.run("ip", "link", "set", n.prefix+"dp", "netns", n.ns("docker"), "name", "eth0")
	n.in("docker", "ip", "address", "add", "172.17.0.2/16", "dev", "eth0")
	n.in("docker", "ip", "link", "set", "eth0", "up")
	n.in("docker", "ip", "route", "add", "default", "via", "172.17.0.1")
	if answer, err := dial(t, n.path("docker"), a.String()+":8080", []byte("x")); err == nil {
		t.Fatalf("a Docker container reached a Fastploy container: %q", answer)
	}
}

func TestIntegrationARestartedContainerKeepsItsAddressAndRemoveCleansUp(t *testing.T) {
	n := newNetwork(t)
	s := n.servers["a"]
	_, first := n.container(s, "r-a", netip.Addr{})
	_, second := n.container(s, "r-b", netip.Addr{})
	// The container's next run: a new namespace, while the old one's veth is still there.
	n.namespace("a-r-a-2")
	again, err := s.stack.Attach(context.Background(), "r-a", n.path("a-r-a-2"), first)
	if err != nil || again != first || second == first {
		t.Fatalf("the restarted container took %s, %v; first %s, second %s", again, err, first, second)
	}
	// Taken by another container, the preference gives way.
	n.namespace("a-r-c")
	third, err := s.stack.Attach(context.Background(), "r-c", n.path("a-r-c"), second)
	if err != nil || third == second {
		t.Fatalf("a third container took %s, %v", third, err)
	}
	// Its address is free once it is gone, but the next container gets another one.
	n.in("a", "ip", "link", "delete", HostName("r-c"))
	_, next := n.container(s, "r-d", netip.Addr{})
	if next == third {
		t.Fatalf("a new container took %s, which another one just gave up", next)
	}
	// Nor does it get one the network document still names, as after an Agent's restart.
	named := next.Next()
	s.stack.Named = func() map[netip.Addr]bool { return map[netip.Addr]bool{named: true} }
	if _, after := n.container(s, "r-e", netip.Addr{}); after == named {
		t.Fatalf("a new container took %s, which the document still names", after)
	}
	subnet := netip.MustParsePrefix(s.subnet)
	if up, err := s.stack.Installed(subnet); !up || err != nil {
		t.Fatalf("fp0 is not up: %v", err)
	}
	if err := s.stack.Remove(); err != nil {
		t.Fatal(err)
	}
	if links := n.in("a", "ip", "-o", "link", "show"); strings.Contains(links, FP0) || strings.Contains(links, HostPrefix) {
		t.Fatalf("Remove left links:\n%s", links)
	}
}
