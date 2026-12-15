//go:build integration && linux

// These tests bring up kernel WireGuard in network namespaces and send real traffic through it. They need root, ip, nft
// and the wireguard module, so they run in a throwaway Incus guest on the test bed. The topology: a public hub, two
// Servers on one LAN behind one masquerade, one behind another, and one
// behind a `random,fully-random` masquerade. Each Server runs the mesh document the control plane's planner wrote for
// it (testdata/planned, the golden files of src/server/compute/mesh-planner.service.unit.spec.ts), so the planner's
// paths are proven on the kernel too.
package mesh

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net"
	"net/netip"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"golang.org/x/sys/unix"
	"golang.zx2c4.com/wireguard/wgctrl"
	"golang.zx2c4.com/wireguard/wgctrl/wgtypes"

	"github.com/fastploy/fastploy/agent/internal/firewall"
	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

var servers = []string{"hub", "lan1", "lan2", "natb", "sym"}

// meshAddress is each Server's wg0 address in the planner's topology.
var meshAddress = map[string]netip.Addr{
	"hub": netip.MustParseAddr("10.192.37.1"), "lan1": netip.MustParseAddr("10.192.37.2"),
	"lan2": netip.MustParseAddr("10.192.37.3"), "natb": netip.MustParseAddr("10.192.37.4"),
	"sym": netip.MustParseAddr("10.192.37.5"),
}

type topology struct {
	t      *testing.T
	prefix string
	meshes map[string]*Mesh
}

func (b *topology) ns(name string) string { return b.prefix + name }

func (b *topology) run(name string, args ...string) string {
	b.t.Helper()
	output, err := exec.Command(name, args...).CombinedOutput()
	if err != nil {
		b.t.Fatalf("%s %s: %v\n%s", name, strings.Join(args, " "), err, output)
	}
	return string(output)
}

func (b *topology) in(ns string, args ...string) string {
	return b.run("ip", append([]string{"netns", "exec", b.ns(ns)}, args...)...)
}

// veth joins two namespaces; an empty address leaves a side unaddressed (a bridge port). The pair is made inside
// them, never in the host's namespace, where udev would give it a new MAC address while the test runs and leave the
// neighbours' ARP and bridge entries pointing at the old one.
func (b *topology) veth(left, leftName, leftAddress, right, rightName, rightAddress string) {
	b.run("ip", "-n", b.ns(left), "link", "add", leftName, "type", "veth", "peer", "name", rightName, "netns", b.ns(right))
	for _, side := range [][3]string{{left, leftName, leftAddress}, {right, rightName, rightAddress}} {
		if side[2] != "" {
			b.run("ip", "-n", b.ns(side[0]), "address", "add", side[2], "dev", side[1])
		}
		b.run("ip", "-n", b.ns(side[0]), "link", "set", side[1], "up")
	}
}

func (b *topology) bridge(ns, name, address string, ports ...string) {
	b.run("ip", "-n", b.ns(ns), "link", "add", name, "type", "bridge")
	if address != "" {
		b.run("ip", "-n", b.ns(ns), "address", "add", address, "dev", name)
	}
	b.run("ip", "-n", b.ns(ns), "link", "set", name, "up")
	for _, port := range ports {
		b.run("ip", "-n", b.ns(ns), "link", "set", port, "master", name)
	}
}

// router is a home router: its WAN on the internet's bridge, its LAN a bridge of its own, masquerading out.
func (b *topology) router(name, wan, lan, flags string, hosts map[string]string) {
	b.veth(name, "wan", wan+"/24", "inet", name, "")
	ports := []string{}
	for host, address := range hosts {
		port := "p" + host
		b.veth(host, "eth0", address+"/24", name, port, "")
		ports = append(ports, port)
		b.run("ip", "-n", b.ns(host), "route", "add", "default", "via", lan)
	}
	b.bridge(name, "lan", lan+"/24", ports...)
	b.in(name, "sysctl", "-qw", "net.ipv4.ip_forward=1")
	rules := fmt.Sprintf("table ip nat {\n chain post {\n type nat hook postrouting priority 100;\n oifname \"wan\" masquerade %s\n }\n}\n", flags)
	command := exec.Command("ip", "netns", "exec", b.ns(name), "nft", "-f", "-")
	command.Stdin = strings.NewReader(rules)
	if output, err := command.CombinedOutput(); err != nil {
		b.t.Fatalf("%s's masquerade: %v\n%s", name, err, output)
	}
}

func newTopology(t *testing.T) *topology {
	t.Helper()
	for _, tool := range []string{"ip", "nft"} {
		if _, err := exec.LookPath(tool); err != nil {
			t.Fatalf("%s is missing", tool)
		}
	}
	b := &topology{t: t, prefix: fmt.Sprintf("m%d", os.Getpid()%10000), meshes: map[string]*Mesh{}}
	for _, name := range append([]string{"inet", "ra", "rb", "rs"}, servers...) {
		b.run("ip", "netns", "add", b.ns(name))
		t.Cleanup(func() { _ = exec.Command("ip", "netns", "delete", b.ns(name)).Run() })
		b.run("ip", "-n", b.ns(name), "link", "set", "lo", "up")
	}
	// The internet: one bridge, the hub and every router's WAN on it, and an address to probe from.
	b.veth("hub", "eth0", "198.51.100.1/24", "inet", "hub", "")
	b.router("ra", "198.51.100.10", "192.168.1.1", "", map[string]string{"lan1": "192.168.1.10", "lan2": "192.168.1.11"})
	b.router("rb", "198.51.100.11", "192.168.2.1", "", map[string]string{"natb": "192.168.2.10"})
	b.router("rs", "198.51.100.12", "192.168.3.1", "random,fully-random", map[string]string{"sym": "192.168.3.10"})
	b.bridge("inet", "pub", "198.51.100.254/24", "hub", "ra", "rb", "rs")
	b.in("hub", "sysctl", "-qw", "net.ipv4.ip_forward=1")
	for _, name := range servers {
		b.meshes[name] = b.mesh(name)
		// Every Server's table: the probe's NFLOG rule, and the hub's forwarding where the document sets it.
		if err := b.meshes[name].System.SetNetwork(context.Background(), firewall.Network{}); err != nil {
			t.Fatal(err)
		}
	}
	return b
}

// inside runs fn with this goroutine's thread in the namespace: sockets it opens stay there.
func (b *topology) inside(ns string, fn func()) {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	origin, err := os.Open("/proc/thread-self/ns/net")
	if err != nil {
		panic(err)
	}
	defer origin.Close()
	target, err := os.Open("/var/run/netns/" + b.ns(ns))
	if err != nil {
		panic(err)
	}
	defer target.Close()
	if err := unix.Setns(int(target.Fd()), unix.CLONE_NEWNET); err != nil {
		panic(err)
	}
	defer func() {
		if err := unix.Setns(int(origin.Fd()), unix.CLONE_NEWNET); err != nil {
			panic(err)
		}
	}()
	fn()
}

// meshTable is what the mesh needs of the Agent's one nftables table (inet fastploy), whose firewall loads it on a
// Server: the outside probe's datagram logged to NFLOG group 5182 before WireGuard sees it, at most 10 a minute from
// each sender and then 120 a minute from all of them, and on a hub the forwarding of its document, every other packet
// from wg0 back out of wg0 dropped. Each call replaces the table whole, as the firewall's loads do.
func meshTable(forward []v1.MeshForward) string {
	var out strings.Builder
	out.WriteString("table inet fastploy {}\nflush table inet fastploy\n")
	out.WriteString("table inet fastploy {\n\tset hub_forward { type ipv4_addr . ipv4_addr; flags interval; }\n}\n")
	out.WriteString("flush set inet fastploy hub_forward\n")
	if len(forward) > 0 {
		elements := make([]string, len(forward))
		for index, entry := range forward {
			elements[index] = entry.From + " . " + entry.To
		}
		fmt.Fprintf(&out, "add element inet fastploy hub_forward { %s }\n", strings.Join(elements, ", "))
	}
	probe := fmt.Sprintf("udp dport %d @th,64,64 0x%x", ListenPort, probeMagic)
	fmt.Fprintf(&out, `table inet fastploy {
	set probes4 { type ipv4_addr; size 65536; flags dynamic,timeout; timeout 1m; }
	chain protect_host {
		type filter hook prerouting priority -310; policy accept;
		%[1]s update @probes4 { ip saddr limit rate 10/minute } log group %[2]d drop
		%[1]s limit rate 120/minute burst 20 packets log group %[2]d drop
		%[1]s drop
	}
	chain forward_mesh {
		type filter hook forward priority -10; policy accept;
		iifname "wg0" oifname "wg0" ip saddr . ip daddr @hub_forward accept
		iifname "wg0" oifname "wg0" counter drop
	}
}
`, probe, ProbeGroup)
	return out.String()
}

// mesh is a Server's Mesh in its namespace: wgctrl's socket opened there, ip and nft run there, pings sent from there.
func (b *topology) mesh(name string) *Mesh {
	var client *wgctrl.Client
	var err error
	b.inside(name, func() { client, err = wgctrl.New() })
	if err != nil {
		b.t.Fatal(err)
	}
	b.t.Cleanup(func() { client.Close() })
	paths := PathsIn(filepath.Join(b.t.TempDir(), name))
	if err := os.MkdirAll(paths.Directory, 0o700); err != nil {
		b.t.Fatal(err)
	}
	if err := os.WriteFile(paths.Key, []byte(testKey(name).String()+"\n"), 0o600); err != nil {
		b.t.Fatal(err)
	}
	ns := b.ns(name)
	return &Mesh{Paths: paths, System: System{
		WireGuard: client,
		Link: IPLink{Run: func(ctx context.Context, _ string, args ...string) ([]byte, error) {
			return exec.CommandContext(ctx, "ip", append([]string{"-n", ns}, args...)...).CombinedOutput()
		}},
		Ping: func(ctx context.Context, address netip.Addr, timeout time.Duration) (rtt time.Duration, err error) {
			b.inside(name, func() { rtt, err = Ping(ctx, address, timeout) })
			return rtt, err
		},
		SetNetwork: func(ctx context.Context, network firewall.Network) error {
			command := exec.CommandContext(ctx, "ip", "netns", "exec", ns, "nft", "-f", "-")
			command.Stdin = strings.NewReader(meshTable(network.Forward))
			if output, err := command.CombinedOutput(); err != nil {
				return fmt.Errorf("%w: %s", err, output)
			}
			return nil
		},
		Now: time.Now,
	}}
}

type planned struct {
	Revision string        `json:"revision"`
	Payload  v1.MeshConfig `json:"payload"`
}

func load(t *testing.T, stage, server string) planned {
	t.Helper()
	data, err := os.ReadFile(filepath.Join("testdata", "planned", stage, server+".json"))
	if err != nil {
		t.Fatal(err)
	}
	var document planned
	if err := json.Unmarshal(data, &document); err != nil {
		t.Fatal(err)
	}
	return document
}

// apply gives every Server its document of the stage at once, as the control plane delivers a plan, and answers what
// each reverted.
func (b *topology) apply(stage string) map[string][]v1.MeshRevert {
	b.t.Helper()
	reverted := map[string][]v1.MeshRevert{}
	var lock sync.Mutex
	var wait sync.WaitGroup
	for _, name := range servers {
		document := load(b.t, stage, name)
		wait.Go(func() {
			out, err := b.meshes[name].Apply(context.Background(), document.Revision, document.Payload)
			if err != nil {
				b.t.Errorf("%s, stage %s: %v", name, stage, err)
			}
			lock.Lock()
			reverted[name] = out
			lock.Unlock()
		})
	}
	wait.Wait()
	return reverted
}

// reachesAll pings every Server over wg0 from every other until each answers, for up to within.
func (b *topology) reachesAll(within time.Duration) {
	b.t.Helper()
	deadline := time.Now().Add(within)
	for _, from := range servers {
		for _, to := range servers {
			if from == to {
				continue
			}
			for {
				if _, err := b.meshes[from].System.Ping(context.Background(), meshAddress[to], time.Second); err == nil {
					break
				}
				if time.Now().After(deadline) {
					b.t.Fatalf("%s does not reach %s over wg0", from, to)
				}
			}
		}
	}
}

// logsProbes says whether a reader is bound to the probe's NFLOG group in the Server's namespace; the file is there
// once nfnetlink_log is loaded.
func (b *topology) logsProbes(name string) bool {
	output, err := exec.Command("ip", "netns", "exec", b.ns(name), "cat", "/proc/net/netfilter/nfnetlink_log").Output()
	if err != nil {
		return false
	}
	for line := range strings.SplitSeq(string(output), "\n") {
		if fields := strings.Fields(line); len(fields) > 0 && fields[0] == fmt.Sprint(ProbeGroup) {
			return true
		}
	}
	return false
}

// eventually checks done every 100 ms until it holds, and fails the test with what after within.
func eventually(t *testing.T, within time.Duration, what string, done func() bool) {
	t.Helper()
	ticker := time.NewTicker(100 * time.Millisecond)
	defer ticker.Stop()
	deadline := time.After(within)
	for !done() {
		select {
		case <-ticker.C:
		case <-deadline:
			t.Fatal(what)
		}
	}
}

func (b *topology) device(name string) *wgtypes.Device {
	device, err := b.meshes[name].System.WireGuard.Device(Interface)
	if err != nil {
		b.t.Fatal(err)
	}
	return device
}

func peerOf(device *wgtypes.Device, name string) *wgtypes.Peer {
	for _, peer := range device.Peers {
		if peer.PublicKey == testKey(name).PublicKey() {
			return &peer
		}
	}
	return nil
}

// The planner's paths on the kernel: DIRECT to the hub from every NAT, NAT to NAT through the hub, the symmetric NAT
// included; then a pair on one LAN moved off the hub without losing a running ping for more than a second.
func TestThePlannersPathsCarryTrafficAndMovingOffTheHubKeepsAPing(t *testing.T) {
	b := newTopology(t)
	if reverted := b.apply("base"); len(slices.Concat(reverted["lan1"], reverted["hub"])) > 0 {
		t.Fatalf("reverted %v", reverted)
	}
	b.reachesAll(20 * time.Second)
	if lan1 := b.device("lan1"); len(lan1.Peers) != 1 || peerOf(lan1, "hub") == nil {
		t.Fatalf("lan1 has peers %v besides the hub", lan1.Peers)
	}
	hub := b.device("hub")
	for _, name := range servers[1:] {
		peer := peerOf(hub, name)
		if peer == nil || peer.LastHandshakeTime.IsZero() || peer.Endpoint == nil {
			t.Fatalf("the hub has no handshake with %s: %+v", name, peer)
		}
	}
	// The hub forwards only the pairs its document names: without natb and sym's, they no longer reach each other.
	forward := load(t, "base", "hub").Payload.Self.Forward
	without := slices.DeleteFunc(slices.Clone(forward), func(entry v1.MeshForward) bool {
		return strings.HasPrefix(entry.From, "10.192.37.4/") && strings.HasPrefix(entry.To, "10.192.37.5/") ||
			strings.HasPrefix(entry.From, "10.192.37.5/") && strings.HasPrefix(entry.To, "10.192.37.4/")
	})
	if err := b.meshes["hub"].System.SetNetwork(context.Background(), firewall.Network{Forward: without}); err != nil {
		t.Fatal(err)
	}
	if _, err := b.meshes["natb"].System.Ping(context.Background(), meshAddress["sym"], 2*time.Second); err == nil {
		t.Fatal("the hub forwarded a pair its document does not name")
	}
	if err := b.meshes["hub"].System.SetNetwork(context.Background(), firewall.Network{Forward: forward}); err != nil {
		t.Fatal(err)
	}
	b.reachesAll(10 * time.Second)
	// The symmetric NAT maps each flow to a random port, and the hub learned the one it uses.
	if port := peerOf(hub, "sym").Endpoint.Port; port == ListenPort {
		t.Logf("sym's NAT kept port %d", port)
	}

	// A ping from lan1 to lan2 runs every 100 ms through the whole move.
	ctx, stop := context.WithCancel(context.Background())
	answers := make(chan time.Time, 4096)
	var answered atomic.Int64
	var pinging sync.WaitGroup
	pinging.Go(func() {
		ticker := time.NewTicker(100 * time.Millisecond)
		defer ticker.Stop()
		for ctx.Err() == nil {
			if _, err := b.meshes["lan1"].System.Ping(ctx, meshAddress["lan2"], 300*time.Millisecond); err == nil {
				answers <- time.Now()
				answered.Add(1)
			}
			select {
			case <-ctx.Done():
			case <-ticker.C:
			}
		}
	})
	answeredBy := func(count int64) func() bool { return func() bool { return answered.Load() >= count } }
	eventually(t, 10*time.Second, "lan2 never answered lan1 through the hub", answeredBy(10))
	b.apply("probe")
	eventually(t, 30*time.Second, "lan1 and lan2 never handshook on their LAN", func() bool {
		lan1, lan2 := peerOf(b.device("lan1"), "lan2"), peerOf(b.device("lan2"), "lan1")
		return lan1 != nil && lan2 != nil && !lan1.LastHandshakeTime.IsZero() && !lan2.LastHandshakeTime.IsZero()
	})
	if reverted := b.apply("move"); len(slices.Concat(reverted["lan1"], reverted["lan2"])) > 0 {
		t.Fatalf("the move was reverted: %v", reverted)
	}
	b.apply("lan")
	// Twenty more answers on the LAN path, so a gap right after the move would show.
	eventually(t, 10*time.Second, "lan2 stopped answering lan1 on their LAN", answeredBy(answered.Load()+20))
	stop()
	pinging.Wait()
	close(answers)
	var gaps []time.Duration
	var last time.Time
	for at := range answers {
		if !last.IsZero() {
			gaps = append(gaps, at.Sub(last))
		}
		last = at
	}
	if len(gaps) < 20 || slices.Max(gaps) > time.Second {
		t.Fatalf("%d answers, longest gap %v", len(gaps)+1, slices.Max(gaps))
	}
	t.Logf("%d answers through the move, longest gap %v", len(gaps)+1, slices.Max(gaps))
	lan2 := peerOf(b.device("lan1"), "lan2")
	// lan2's address and its containers' subnet both moved to the LAN peer, and the hub forwards neither any more.
	allowed := []netip.Prefix{netip.MustParsePrefix("10.42.4.0/23"), netip.MustParsePrefix("10.192.37.3/32")}
	if lan2.Endpoint.String() != "192.168.1.11:51820" || !slices.Equal(prefixesOf(lan2.AllowedIPs), allowed) {
		t.Fatalf("lan1's peer lan2 %+v", lan2)
	}
	if set := b.in("hub", "nft", "list", "set", "inet", "fastploy", "hub_forward"); strings.Contains(set,
		"10.192.37.2 . 10.192.37.3") || strings.Contains(set, "10.42.2.0/23 . 10.42.4.0/23") ||
		!strings.Contains(set, "10.192.37.4 . 10.192.37.5") || !strings.Contains(set, "10.42.6.0/23 . 10.42.8.0/23") {
		t.Fatalf("the hub's forwarding after the move:\n%s", set)
	}
	b.reachesAll(10 * time.Second)
}

// A swap to a wrong endpoint reverts within 15 seconds, and the peer is reached again.
func TestASwapToAWrongEndpointRevertsWithin15Seconds(t *testing.T) {
	b := newTopology(t)
	b.apply("base")
	b.reachesAll(20 * time.Second)
	document := load(t, "base", "natb")
	swap := clone(document.Payload)
	swap.Peers[0].Endpoint = pointer("198.51.100.99:51820")
	swap.Peers[0].PreviousEndpoint = pointer("198.51.100.1:51820")
	swap.Peers[0].RevertAfter = pointer(15)
	// The trial's 15 s are read from a clock that moves a quarter second at each reading, so a loaded machine does not
	// make the revert look late.
	clock := &steppingClock{now: time.Now(), step: 250 * time.Millisecond}
	b.meshes["natb"].System.Now = clock.Now
	started := clock.Now()
	reverted, err := b.meshes["natb"].Apply(context.Background(), "sha256:swap", swap)
	elapsed := clock.Now().Sub(started)
	b.meshes["natb"].System.Now = time.Now
	if err != nil || len(reverted) != 1 || reverted[0].Server != "hub" {
		t.Fatalf("reverted %+v: %v", reverted, err)
	}
	if elapsed < 15*time.Second || elapsed > 16*time.Second {
		t.Fatalf("reverted after %v of its 15 s", elapsed)
	}
	if hub := peerOf(b.device("natb"), "hub"); hub.Endpoint.String() != "198.51.100.1:51820" {
		t.Fatalf("natb's hub endpoint %v", hub.Endpoint)
	}
	if _, err := b.meshes["natb"].System.Ping(context.Background(), meshAddress["hub"], 3*time.Second); err != nil {
		t.Fatalf("natb does not reach the hub after the revert: %v", err)
	}
	t.Logf("reverted after %v", elapsed.Round(100*time.Millisecond))
}

// wg0 comes up from disk with no control plane at all, and its peers answer.
func TestWg0ComesUpFromDiskAlone(t *testing.T) {
	b := newTopology(t)
	b.apply("base")
	b.reachesAll(20 * time.Second)
	b.run("ip", "-n", b.ns("lan1"), "link", "delete", "wg0")
	rebooted := b.mesh("lan1")
	rebooted.Paths = b.meshes["lan1"].Paths
	b.meshes["lan1"] = rebooted
	if err := rebooted.Boot(context.Background()); err != nil {
		t.Fatal(err)
	}
	b.reachesAll(20 * time.Second)
	if address := b.run("ip", "-n", b.ns("lan1"), "-4", "-o", "address", "show", "dev", "wg0"); !strings.Contains(address,
		"10.192.37.2/24") || !strings.Contains(b.run("ip", "-n", b.ns("lan1"), "link", "show", "wg0"), "mtu 1280") {
		t.Fatalf("wg0 after boot: %s", address)
	}
}

// The outside probe's datagram reaches the Agent of a Server on a public address and never WireGuard; behind a NAT it
// reaches nobody, so the Server is NAT. The firewall logs at most 10 a minute from one sender.
func TestTheOutsideProbeReachesOnlyAPublicServer(t *testing.T) {
	b := newTopology(t)
	b.apply("base")
	b.reachesAll(20 * time.Second)
	read := func(name string) chan v1.ProbeReceipt {
		probes := make(chan v1.ProbeReceipt, 64)
		deliver := func(receipt v1.ProbeReceipt) {
			select {
			case probes <- receipt:
			default:
			}
		}
		ctx, stop := context.WithCancel(context.Background())
		t.Cleanup(stop)
		netns, err := os.Open("/var/run/netns/" + b.ns(name))
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { netns.Close() })
		go func() {
			if err := ReadProbes(ctx, int(netns.Fd()), deliver); err != nil && ctx.Err() == nil {
				t.Errorf("%s: %v", name, err)
			}
		}()
		return probes
	}
	hubProbes, natbProbes := read("hub"), read("natb")
	for _, name := range []string{"hub", "natb"} {
		eventually(t, 5*time.Second, name+"'s Agent never bound NFLOG group 5182", func() bool {
			return b.logsProbes(name)
		})
	}
	send := func(address string, nonce byte) {
		b.inside("inet", func() {
			connection, err := net.Dial("udp4", address)
			if err != nil {
				t.Fatal(err)
			}
			defer connection.Close()
			payload := append([]byte(probeMagic), slices.Repeat([]byte{nonce}, nonceLength)...)
			if _, err := connection.Write(payload); err != nil {
				t.Fatal(err)
			}
		})
	}
	send("198.51.100.1:51820", 'a')
	send("198.51.100.11:51820", 'b')
	select {
	case probe := <-hubProbes:
		if probe.Nonce != "YWFhYWFhYWFhYWFhYWFhYQ" {
			t.Fatalf("nonce %q", probe.Nonce)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the hub's Agent never read the probe")
	}
	select {
	case probe := <-natbProbes:
		t.Fatalf("a Server behind a NAT read %+v", probe)
	case <-time.After(2 * time.Second):
	}
	// A flood from the control plane's own address (spoofed) uses up that sender's 10 a minute; the real probe after it is
	// still logged, by the global limit past the per-sender one, and the Agent keeps only the nonce it expects.
	for nonce := byte('c'); nonce < 'c'+15; nonce++ {
		send("198.51.100.1:51820", nonce)
	}
	send("198.51.100.1:51820", 'z')
	real := base64.RawURLEncoding.EncodeToString(slices.Repeat([]byte{'z'}, nonceLength))
	deadline := time.After(5 * time.Second)
	for found := false; !found; {
		select {
		case probe := <-hubProbes:
			found = probe.Nonce == real
		case <-deadline:
			t.Fatal("the real probe after a flood from its sender was never logged")
		}
	}
	// WireGuard never saw the datagrams: every peer still answers.
	b.reachesAll(10 * time.Second)
}

func prefixesOf(networks []net.IPNet) []netip.Prefix {
	out := make([]netip.Prefix, 0, len(networks))
	for _, network := range networks {
		address, _ := netip.AddrFromSlice(network.IP)
		bits, _ := network.Mask.Size()
		out = append(out, netip.PrefixFrom(address.Unmap(), bits))
	}
	slices.SortFunc(out, func(x, y netip.Prefix) int { return x.Addr().Compare(y.Addr()) })
	return out
}
