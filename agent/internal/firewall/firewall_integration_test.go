//go:build integration && linux

// These tests load the rendered table into a real kernel and send real traffic through it. They need root, nft and ip,
// so they run in a throwaway Incus guest on the test bed (the go-integration job). Each builds its own network
// namespaces, a Server with a public interface, the mesh's wg0 (a veth standing in for WireGuard) and a container on
// its routed veth, and removes them after.
package firewall

import (
	"errors"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/unix"

	"github.com/fastploy/fastploy/agent/internal/hostpolicy"
)

const (
	serverPublic  = "192.0.2.1"
	visitor       = "192.0.2.2"
	serverMesh    = "10.192.37.1"
	meshPeer      = "10.192.37.2"
	serverPublic6 = "2001:db8:1::1"
	visitor6      = "2001:db8:1::2"
	// The Server's end of its container's veth, and the container's own address, in the container subnet set.
	containerGateway = "10.42.0.1"
	container        = "10.42.0.5"
	// spoofed is a container subnet address a visitor on the internet sends from.
	spoofed = "10.42.9.9"
)

// testbed is a Server (srv) reached from the internet (pub), from another Server over the mesh (mesh) and from its own
// container (ctr), whose veth's host end is fpc1.
type testbed struct {
	t      *testing.T
	prefix string
}

func newTestbed(t *testing.T) *testbed {
	t.Helper()
	for _, tool := range []string{"nft", "ip"} {
		if _, err := exec.LookPath(tool); err != nil {
			t.Fatalf("%s is missing: these tests need nftables and iproute2", tool)
		}
	}
	bed := &testbed{t: t, prefix: fmt.Sprintf("fw%d", os.Getpid()%10000)}
	srv, pub, mesh, ctr := bed.ns("srv"), bed.ns("pub"), bed.ns("mesh"), bed.ns("ctr")
	for _, name := range []string{srv, pub, mesh, ctr} {
		bed.run("ip", "netns", "add", name)
		t.Cleanup(func() { _ = exec.Command("ip", "netns", "delete", name).Run() })
		bed.run("ip", "-n", name, "link", "set", "lo", "up")
	}
	bed.link(srv, "eth0", serverPublic, pub, "eth0", visitor)
	for _, side := range [][2]string{{srv, serverPublic6}, {pub, visitor6}} {
		bed.run("ip", "-n", side[0], "-6", "address", "add", side[1]+"/64", "dev", "eth0", "nodad")
	}
	bed.link(srv, "wg0", serverMesh, mesh, "wg0", meshPeer)
	bed.link(srv, "fpc1", containerGateway, ctr, "eth0", container)
	bed.run("ip", "-n", ctr, "route", "add", "default", "via", containerGateway)
	// The visitor also sends from a container subnet address, and the Server answers it on the public interface, as it
	// would through a default route: only the interface it arrives on tells it from a container.
	bed.run("ip", "-n", pub, "address", "add", spoofed+"/32", "dev", "eth0")
	bed.run("ip", "-n", srv, "route", "add", spoofed+"/32", "via", visitor)
	return bed
}

// secondContainer adds another of the Server's containers, whose veth's host end is fpc2, at address.
func (b *testbed) secondContainer(name, address string) {
	srv, ctr := b.ns("srv"), b.ns(name)
	b.run("ip", "netns", "add", ctr)
	b.t.Cleanup(func() { _ = exec.Command("ip", "netns", "delete", ctr).Run() })
	b.run("ip", "link", "add", "fpc2", "netns", srv, "type", "veth", "peer", "name", "eth0", "netns", ctr)
	b.run("ip", "-n", srv, "link", "set", "fpc2", "up")
	b.run("ip", "-n", srv, "route", "add", address+"/32", "dev", "fpc2")
	b.run("ip", "-n", ctr, "address", "add", address+"/32", "dev", "eth0")
	b.run("ip", "-n", ctr, "link", "set", "eth0", "up")
	b.run("ip", "-n", ctr, "route", "add", "default", "via", containerGateway, "dev", "eth0", "onlink")
}

func (b *testbed) ns(name string) string { return b.prefix + "-" + name }

func (b *testbed) run(name string, args ...string) string {
	b.t.Helper()
	output, err := exec.Command(name, args...).CombinedOutput()
	if err != nil {
		b.t.Fatalf("%s %s: %v\n%s", name, strings.Join(args, " "), err, output)
	}
	return string(output)
}

// link joins two namespaces with a veth made inside them, never in the host's namespace, where udev would give it a
// new MAC address while the test runs and leave the neighbours' ARP entries pointing at the old one.
func (b *testbed) link(left, leftName, leftAddress, right, rightName, rightAddress string) {
	b.run("ip", "-n", left, "link", "add", leftName, "type", "veth", "peer", "name", rightName, "netns", right)
	for _, side := range [][3]string{{left, leftName, leftAddress}, {right, rightName, rightAddress}} {
		b.run("ip", "-n", side[0], "address", "add", side[2]+"/24", "dev", side[1])
		b.run("ip", "-n", side[0], "link", "set", side[1], "up")
	}
}

// load renders state and loads it on the Server as the Agent does: nft checks it, then loads it.
func (b *testbed) load(state State) {
	b.t.Helper()
	file := filepath.Join(b.t.TempDir(), "firewall.nft")
	if err := os.WriteFile(file, []byte(Render(state)), 0o600); err != nil {
		b.t.Fatal(err)
	}
	b.run("ip", "netns", "exec", b.ns("srv"), "nft", "-c", "-f", file)
	b.run("ip", "netns", "exec", b.ns("srv"), "nft", "-f", file)
}

// inside runs fn with this goroutine's thread in the namespace: sockets it opens stay there.
func (b *testbed) inside(name string, fn func()) {
	b.t.Helper()
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	origin, err := os.Open("/proc/thread-self/ns/net")
	if err != nil {
		b.t.Fatal(err)
	}
	defer origin.Close()
	target, err := os.Open("/var/run/netns/" + b.ns(name))
	if err != nil {
		b.t.Fatal(err)
	}
	defer target.Close()
	if err := unix.Setns(int(target.Fd()), unix.CLONE_NEWNET); err != nil {
		b.t.Fatal(err)
	}
	defer func() {
		if err := unix.Setns(int(origin.Fd()), unix.CLONE_NEWNET); err != nil {
			panic(err)
		}
	}()
	fn()
}

// listen opens TCP listeners on the Server's every address, accepting and closing each connection.
func (b *testbed) listen(ports ...int) {
	b.inside("srv", func() {
		for _, port := range ports {
			listener, err := net.Listen("tcp", fmt.Sprintf(":%d", port))
			if err != nil {
				b.t.Fatal(err)
			}
			b.t.Cleanup(func() { listener.Close() })
			go func() {
				for {
					connection, err := listener.Accept()
					if err != nil {
						return
					}
					connection.Close()
				}
			}()
		}
	})
}

// publish stands in for the Agent's ports table: a listener on port in the container, and the Server translating its
// own addresses' port to it.
func (b *testbed) publish(port int) {
	b.inside("ctr", func() {
		listener, err := net.Listen("tcp4", fmt.Sprintf("%s:%d", container, port))
		if err != nil {
			b.t.Fatal(err)
		}
		b.t.Cleanup(func() { listener.Close() })
		go func() {
			for {
				connection, err := listener.Accept()
				if err != nil {
					return
				}
				connection.Close()
			}
		}()
	})
	file := filepath.Join(b.t.TempDir(), "ports.nft")
	table := fmt.Sprintf("table ip ports {\n\tchain prerouting {\n\t\ttype nat hook prerouting priority dstnat; policy accept;\n"+
		"\t\tfib daddr type local tcp dport %[1]d dnat to %[2]s:%[1]d\n\t}\n}\n", port, container)
	if err := os.WriteFile(file, []byte(table), 0o600); err != nil {
		b.t.Fatal(err)
	}
	b.run("ip", "netns", "exec", b.ns("srv"), "nft", "-f", file)
	b.run("ip", "netns", "exec", b.ns("srv"), "sysctl", "-qw", "net.ipv4.ip_forward=1")
}

// reaches is whether a TCP connection from one namespace to address:port is accepted. A dropped SYN times out.
func (b *testbed) reaches(from, address string, port int) bool {
	return b.reachesFrom(from, "", address, port)
}

// reachesFrom is reaches from the source address given, or the one the route chooses when it is empty.
func (b *testbed) reachesFrom(from, source, address string, port int) bool {
	reached := false
	b.inside(from, func() {
		dialer := net.Dialer{Timeout: 400 * time.Millisecond}
		if source != "" {
			dialer.LocalAddr = &net.TCPAddr{IP: net.ParseIP(source)}
		}
		connection, err := dialer.Dial("tcp", net.JoinHostPort(address, fmt.Sprint(port)))
		if err == nil {
			connection.Close()
			reached = true
		} else if !errors.Is(err, os.ErrDeadlineExceeded) && !strings.Contains(err.Error(), "timeout") {
			b.t.Fatalf("dial %s:%d from %s: %v", address, port, from, err)
		}
	})
	return reached
}

func (b *testbed) expect(from, address string, ports map[int]bool) {
	b.t.Helper()
	for port, open := range ports {
		if got := b.reaches(from, address, port); got != open {
			b.t.Errorf("from %s, %s:%d reached %v, want %v", from, address, port, got, open)
		}
	}
}

var listening = []int{80, 443, 8080, 30500, 30501}

// No public port range is kept aside: before a lockdown, every port that listens answers.
func TestIntegrationInstalledTableClosesNoPort(t *testing.T) {
	bed := newTestbed(t)
	bed.listen(listening...)
	bed.load(State{})
	bed.expect("pub", serverPublic, map[int]bool{80: true, 443: true, 8080: true, 30500: true, 30501: true})
	bed.expect("mesh", serverMesh, map[int]bool{30501: true})
	bed.expect("ctr", containerGateway, map[int]bool{30501: true})
	bed.expect("ctr", serverPublic, map[int]bool{30501: true})
}

// A container subnet address is trusted only from a container's veth: from the internet it is any visitor's.
func TestIntegrationAContainerAddressFromTheInternetIsNotTrusted(t *testing.T) {
	bed := newTestbed(t)
	bed.listen(listening...)
	if !bed.reachesFrom("pub", spoofed, serverPublic, 30501) {
		t.Fatal("the visitor cannot reach the Server from a container subnet address without the table")
	}
	security := &hostpolicy.Desired{Revision: "r1", Lockdown: hostpolicy.LockdownStandard, Rules: []hostpolicy.Rule{
		{Protocol: "tcp", PortStart: 80, PortEnd: 80},
	}}
	for _, state := range []State{{}, {Security: security}, {Fenced: true, Security: security}} {
		bed.load(state)
		for _, port := range []int{8080, 30501} {
			open := state.Security == nil
			if got := bed.reachesFrom("pub", spoofed, serverPublic, port); got != open {
				t.Errorf("lockdown %v, fenced %v: port %d from %s reached %v", state.Security != nil, state.Fenced, port,
					spoofed, got)
			}
			if !bed.reaches("ctr", containerGateway, port) {
				t.Errorf("lockdown %v, fenced %v: the container cannot reach port %d", state.Security != nil, state.Fenced,
					port)
			}
		}
	}
}

func TestIntegrationLockdownAndAppPublicPortsApplyAsToday(t *testing.T) {
	bed := newTestbed(t)
	bed.listen(listening...)
	security := &hostpolicy.Desired{Revision: "r1", Lockdown: hostpolicy.LockdownStandard, Rules: []hostpolicy.Rule{
		{Protocol: "tcp", PortStart: 80, PortEnd: 80},
		{Protocol: "tcp", PortStart: 443, PortEnd: 443, Source: "198.51.100.0/24"},
		{Protocol: "tcp", PortStart: 30500, PortEnd: 30500},
	}, Blocking: &hostpolicy.Blocking{}}
	bed.load(State{Security: security})
	bed.expect("pub", serverPublic, map[int]bool{80: true, 443: false, 8080: false, 30500: true, 30501: false})
	bed.expect("mesh", serverMesh, map[int]bool{8080: true, 30501: true})
	bed.expect("ctr", containerGateway, map[int]bool{8080: true, 30501: true})
	// The Server's own outbound connections are answered: their replies come back to an ephemeral port.
	bed.inside("pub", func() {
		listener, err := net.Listen("tcp4", visitor+":9000")
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { listener.Close() })
		go func() {
			for {
				connection, err := listener.Accept()
				if err != nil {
					return
				}
				connection.Close()
			}
		}()
	})
	if !bed.reaches("srv", visitor, 9000) {
		t.Error("the Server cannot connect out under the lockdown")
	}

	// The visitor's address blocked: dropped even where a rule opens the port, except TCP 80.
	security.Blocking = &hostpolicy.Blocking{Addresses: []string{visitor}}
	bed.load(State{Security: security})
	bed.expect("pub", serverPublic, map[int]bool{80: true, 30500: false})

	// The lockdown off: everything public.
	security.Lockdown = hostpolicy.LockdownOff
	bed.load(State{Security: security})
	bed.expect("pub", serverPublic, map[int]bool{8080: true, 443: true, 30500: true, 30501: true})
	if strings.Contains(bed.run("ip", "netns", "exec", bed.ns("srv"), "nft", "list", "table", "inet", "fastploy"), "chain inbound") {
		t.Error("the lockdown's chain stayed after the lockdown was turned off")
	}
}

// A container reaches its own Server's public address as the internet does: the ports the lockdown opens, the Server's
// own and those translated to a container, and no other.
func TestIntegrationTheLockdownHoldsForTheServersOwnContainers(t *testing.T) {
	bed := newTestbed(t)
	bed.listen(listening...)
	bed.publish(30600)
	security := &hostpolicy.Desired{Revision: "r1", Lockdown: hostpolicy.LockdownStandard, Rules: []hostpolicy.Rule{
		{Protocol: "tcp", PortStart: 80, PortEnd: 80},
		// A port limited to some sources names the Compute's containers among them (src/server/compute/own-addresses.utils.ts).
		{Protocol: "tcp", PortStart: 443, PortEnd: 443, Source: "198.51.100.0/24"},
		{Protocol: "tcp", PortStart: 443, PortEnd: 443, Source: ContainerRange},
		{Protocol: "tcp", PortStart: 30500, PortEnd: 30500, Source: "198.51.100.0/24"},
		{Protocol: "tcp", PortStart: 30600, PortEnd: 30600},
	}}
	bed.load(State{Security: security})
	bed.secondContainer("ctr2", "10.42.1.5")
	bed.expect("ctr2", serverPublic, map[int]bool{80: true, 443: true, 8080: false, 30500: false, 30600: true})
	bed.expect("ctr", serverPublic, map[int]bool{80: true, 443: true, 8080: false, 30500: false})
	bed.expect("ctr", containerGateway, map[int]bool{8080: true})
}

// A fenced Server closes web traffic and the Apps' TCP and UDP ports, which the Agent's ports table translates to a
// container (here a stand-in table translating 30600 to the container), but not the mesh's way to them.
func TestIntegrationTheFencedProfileClosesWebTrafficButNotTheSession(t *testing.T) {
	bed := newTestbed(t)
	bed.listen(listening...)
	bed.publish(30600)
	security := &hostpolicy.Desired{Revision: "r1", Lockdown: hostpolicy.LockdownOff, Rules: []hostpolicy.Rule{
		{Protocol: "tcp", PortStart: 30600, PortEnd: 30600},
	}}
	bed.load(State{Security: security})
	bed.expect("pub", serverPublic, map[int]bool{80: true, 443: true, 30600: true})
	bed.load(State{Fenced: true, Security: security})
	bed.expect("pub", serverPublic, map[int]bool{80: false, 443: false, 30600: false, 8080: true})
	bed.expect("mesh", serverMesh, map[int]bool{80: true, 30600: true})
	bed.expect("ctr", serverPublic, map[int]bool{80: true})
	bed.inside("pub", func() {
		listener, err := net.Listen("tcp4", visitor+":443")
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { listener.Close() })
		go func() {
			for {
				connection, err := listener.Accept()
				if err != nil {
					return
				}
				connection.Close()
			}
		}()
	})
	if !bed.reaches("srv", visitor, 443) {
		t.Error("a fenced Server lost its outbound HTTPS, which carries the Agent's session")
	}
}

func TestIntegrationTheProbeDatagramNeverReachesWireGuardsPort(t *testing.T) {
	bed := newTestbed(t)
	bed.load(State{})
	var socket *net.UDPConn
	bed.inside("srv", func() {
		var err error
		socket, err = net.ListenUDP("udp4", &net.UDPAddr{Port: 51820})
		if err != nil {
			t.Fatal(err)
		}
	})
	t.Cleanup(func() { socket.Close() })
	send := func(payload string) {
		bed.inside("pub", func() {
			connection, err := net.Dial("udp4", serverPublic+":51820")
			if err != nil {
				t.Fatal(err)
			}
			defer connection.Close()
			if _, err := connection.Write([]byte(payload)); err != nil {
				t.Fatal(err)
			}
		})
	}
	received := func() string {
		buffer := make([]byte, 64)
		_ = socket.SetReadDeadline(time.Now().Add(500 * time.Millisecond))
		size, _, err := socket.ReadFromUDP(buffer)
		if err != nil {
			return ""
		}
		return string(buffer[:size])
	}
	send("FPPROBE1" + strings.Repeat("n", 16))
	if got := received(); got != "" {
		t.Fatalf("the probe reached the port: %q", got)
	}
	// A WireGuard message starts with its type, 1 to 4, and passes.
	send("\x01\x00\x00\x00handshake")
	if got := received(); got != "\x01\x00\x00\x00handshake" {
		t.Fatalf("a WireGuard datagram did not pass: %q", got)
	}
}

func TestIntegrationTheSameFileLoadsIntoAnEmptyKernelAsAtBoot(t *testing.T) {
	bed := newTestbed(t)
	state := State{Fenced: true, Security: standard()}
	bed.load(state)
	// -s leaves the counters' values out: a stray packet on the live namespace is not a difference in the rules.
	before := bed.run("ip", "netns", "exec", bed.ns("srv"), "nft", "-s", "list", "table", "inet", "fastploy")
	boot := bed.ns("boot")
	bed.run("ip", "netns", "add", boot)
	t.Cleanup(func() { _ = exec.Command("ip", "netns", "delete", boot).Run() })
	file := filepath.Join(t.TempDir(), "firewall.nft")
	if err := os.WriteFile(file, []byte(Render(state)), 0o600); err != nil {
		t.Fatal(err)
	}
	bed.run("ip", "netns", "exec", boot, "nft", "-f", file)
	if after := bed.run("ip", "netns", "exec", boot, "nft", "-s", "list", "table", "inet", "fastploy"); after != before {
		t.Fatalf("at boot:\n%s\nlive:\n%s", after, before)
	}
}

// serveOnVisitor accepts TCP connections on the visitor's port, as a server on the internet the Server connects to.
func (b *testbed) serveOnVisitor(port int) {
	b.inside("pub", func() {
		listener, err := net.Listen("tcp4", net.JoinHostPort(visitor, fmt.Sprint(port)))
		if err != nil {
			b.t.Fatal(err)
		}
		b.t.Cleanup(func() { listener.Close() })
		go func() {
			for {
				connection, err := listener.Accept()
				if err != nil {
					return
				}
				connection.Close()
			}
		}()
	})
}

// connectsOutFrom is whether the Server's connection from its own local port reaches the visitor: the reply comes back
// to that port.
func (b *testbed) connectsOutFrom(localPort, port int) bool {
	reached := false
	b.inside("srv", func() {
		dialer := net.Dialer{Timeout: 400 * time.Millisecond, LocalAddr: &net.TCPAddr{Port: localPort}}
		connection, err := dialer.Dial("tcp4", net.JoinHostPort(visitor, fmt.Sprint(port)))
		if err == nil {
			connection.Close()
			reached = true
		}
	})
	return reached
}

// A reply to the Server's own connection, or to a container's masqueraded one, comes back to an ephemeral port, which
// a fenced Server still lets through.
func TestIntegrationRepliesToTheServersOwnConnectionsPassOnPublicPorts(t *testing.T) {
	bed := newTestbed(t)
	bed.serveOnVisitor(9000)
	local := 30700
	for _, state := range []State{{}, {Fenced: true}} {
		bed.load(state)
		for range 2 {
			local++
			if !bed.connectsOutFrom(local, 9000) {
				t.Errorf("fenced %v: the reply to the Server's connection from port %d was dropped", state.Fenced, local)
			}
		}
	}
}

// Every port rule holds over IPv6 as over IPv4.
func TestIntegrationPortRulesHoldOverIPv6(t *testing.T) {
	bed := newTestbed(t)
	bed.listen(listening...)
	security := &hostpolicy.Desired{Revision: "r1", Lockdown: hostpolicy.LockdownOff, Rules: []hostpolicy.Rule{
		{Protocol: "tcp", PortStart: 30500, PortEnd: 30500},
	}}
	bed.load(State{Security: security})
	bed.expect("pub", serverPublic6, map[int]bool{80: true, 8080: true, 30500: true, 30501: true})
	security.Lockdown = hostpolicy.LockdownStandard
	security.Rules = append(security.Rules, hostpolicy.Rule{Protocol: "tcp", PortStart: 8080, PortEnd: 8080, Source: visitor6})
	bed.load(State{Security: security})
	bed.expect("pub", serverPublic6, map[int]bool{80: false, 8080: true, 30500: true, 30501: false})
	bed.load(State{Fenced: true, Security: security})
	bed.expect("pub", serverPublic6, map[int]bool{80: false, 8080: true, 30500: true})
}

// The probe's datagrams are limited per sender: each sender is counted on its own, in the table's meter.
func TestIntegrationTheProbeIsLimitedPerSender(t *testing.T) {
	bed := newTestbed(t)
	bed.load(State{})
	bed.inside("pub", func() {
		for _, address := range []string{serverPublic, serverPublic6} {
			connection, err := net.Dial("udp", net.JoinHostPort(address, "51820"))
			if err != nil {
				t.Fatal(err)
			}
			if _, err := connection.Write([]byte("FPPROBE1" + strings.Repeat("n", 16))); err != nil {
				t.Fatal(err)
			}
			connection.Close()
		}
	})
	// The kernel counts a datagram once it has crossed the veth, after Write returns: each listing is the wait.
	for set, sender := range map[string]string{"probes4": visitor, "probes6": visitor6} {
		deadline := time.Now().Add(5 * time.Second)
		listed := bed.run("ip", "netns", "exec", bed.ns("srv"), "nft", "list", "set", "inet", "fastploy", set)
		for !strings.Contains(listed, sender) && time.Now().Before(deadline) {
			listed = bed.run("ip", "netns", "exec", bed.ns("srv"), "nft", "list", "set", "inet", "fastploy", set)
		}
		if !strings.Contains(listed, sender) {
			t.Errorf("%s does not count %s:\n%s", set, sender, listed)
		}
	}
}
