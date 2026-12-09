//go:build integration && linux

package netstack

import (
	"context"
	"fmt"
	"net"
	"net/netip"
	"strings"
	"testing"
	"time"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

// These tests publish TCP and UDP ports on the three Servers of netstack_integration_test.go,
// with the real ports table loaded beside the private addresses' and the Traffic rules', and reach them from the
// internet's namespace on the underlay.

// publishOn applies, on every Server, a document with web's private address over endpoints, web admitting only its
// TCP 8080 and UDP 9000 (DENY_ALL otherwise), and ports.
func publishOn(t *testing.T, n *network, privates []*Private, revision string, endpoints []netip.Addr,
	ports []v1.PublicPort) {
	t.Helper()
	names := make([]string, len(endpoints))
	for index, endpoint := range endpoints {
		names[index] = endpoint.String()
	}
	isolation := v1.Isolation{Apps: []v1.TrafficRules{{App: "web", Environment: prod, Inbound: v1.TrafficDenyAll,
		Outbound: v1.TrafficDenyAll, Ports: []v1.OpenPort{{Port: 8080, Protocol: "TCP"}, {Port: 9000, Protocol: "UDP"}},
		ProxyPorts: []int{}}}, Members: []v1.Member{}, Registry: []string{}}
	for _, address := range n.addresses {
		isolation.Members = append(isolation.Members, v1.Member{Address: address.String(), App: "web",
			Environment: prod, Role: v1.RoleApp})
	}
	for _, s := range n.servers {
		isolation.Hosts = append(isolation.Hosts, Gateway(netip.MustParsePrefix(s.subnet)).String())
	}
	for _, private := range privates {
		document := v1.NetConfig{Addresses: []v1.PrivateAddress{{Address: vip, App: "web", Environment: prod,
			Names: []string{"web"}, Endpoints: names}}, Isolation: isolation, Ports: ports}
		if outcome := private.Execute(context.Background(), item(revision), &document); outcome.State != v1.ResultSucceeded {
			t.Fatalf("%s", outcome.Error)
		}
	}
}

// echoSource answers each UDP datagram at address in the namespace with the address it came from.
func echoSource(t *testing.T, namespace, address string) {
	t.Helper()
	var packets net.PacketConn
	var err error
	inside(t, namespace, func() { packets, err = net.ListenPacket("udp4", address) })
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { packets.Close() })
	go func() {
		buffer := make([]byte, 64)
		for {
			_, from, err := packets.ReadFrom(buffer)
			if err != nil {
				return
			}
			_, _ = packets.WriteTo([]byte(from.(*net.UDPAddr).IP.String()), from)
		}
	}()
}

// exchangeUDP sends a datagram from the namespace to address and answers the reply, empty when none came in time.
func exchangeUDP(t *testing.T, namespace, address string) string {
	t.Helper()
	var packets net.PacketConn
	var err error
	inside(t, namespace, func() { packets, err = net.ListenPacket("udp4", ":0") })
	if err != nil {
		t.Fatal(err)
	}
	defer packets.Close()
	_, _ = packets.WriteTo([]byte("?"), net.UDPAddrFromAddrPort(netip.MustParseAddrPort(address)))
	_ = packets.SetReadDeadline(time.Now().Add(time.Second))
	buffer := make([]byte, 64)
	read, _, _ := packets.ReadFrom(buffer)
	return string(buffer[:read])
}

// A public TCP port reaches web's only Replica on Server c from Server b, through the hub, and the Replica sees b's
// gateway; a port that keeps the client's address answers on the Server with a Replica, over TCP and UDP, with the
// visitor's own address, and not on a Server without one. Admitted by the ports alone: web's rule is DENY_ALL.
func TestIntegrationPublicPortsReachReplicasOnTheirServersOrAcrossTheMesh(t *testing.T) {
	n := newNetwork(t)
	nsB, b := n.container(n.servers["b"], "web-b", netip.Addr{})
	nsC, c := n.container(n.servers["c"], "web-c", netip.Addr{})
	for _, replica := range []struct {
		namespace string
		address   netip.Addr
	}{{nsB, b}, {nsC, c}} {
		listen(t, replica.namespace, replica.address.String()+":8080")
		echoSource(t, replica.namespace, replica.address.String()+":9000")
	}
	privates := []*Private{n.privateOn(n.servers["a"]), n.privateOn(n.servers["b"]), n.privateOn(n.servers["c"])}
	publishOn(t, n, privates, "r1", []netip.Addr{c}, []v1.PublicPort{
		{Port: 41234, Protocol: "TCP", Address: vip, Target: 8080},
	})
	visitor := n.path("inet")
	bAddress, cAddress := n.servers["b"].underlay, n.servers["c"].underlay
	bGateway := Gateway(netip.MustParsePrefix(n.servers["b"].subnet)).String()
	var answer string
	eventually(t, 30*time.Second, func() bool {
		answer, _ = dial(t, visitor, bAddress+":41234", []byte("x"))
		return answer == bGateway+" 1"
	}, func() string { return fmt.Sprintf("b's public port answered %q, want from %s", answer, bGateway) })

	publishOn(t, n, privates, "r2", []netip.Addr{b, c}, []v1.PublicPort{
		{Port: 30882, Protocol: "TCP", Address: vip, Target: 8080, KeepClientAddress: true},
		{Port: 30882, Protocol: "UDP", Address: vip, Target: 9000, KeepClientAddress: true},
	})
	for _, server := range []string{bAddress, cAddress} {
		if answer, err := dial(t, visitor, server+":30882", []byte("x")); answer != internet+" 1" {
			t.Errorf("TCP %s:30882 answered %q, %v; want the visitor's address", server, answer, err)
		}
		if answer := exchangeUDP(t, visitor, server+":30882"); answer != internet {
			t.Errorf("UDP %s:30882 answered %q, want the visitor's address", server, answer)
		}
	}
	aAddress := n.servers["a"].underlay
	if answer, err := dial(t, visitor, aAddress+":30882", []byte("x")); err == nil || !strings.Contains(err.Error(), "refused") {
		t.Errorf("TCP on a Server without a Replica answered %q, %v", answer, err)
	}
	if answer := exchangeUDP(t, visitor, aAddress+":30882"); answer != "" {
		t.Errorf("UDP on a Server without a Replica answered %q", answer)
	}
}

// A UDP visitor keeping its port moves to a live Replica at once when its Replica leaves the endpoints.
func TestIntegrationAPublicUDPPortLeavesNoBlackHole(t *testing.T) {
	n := newNetwork(t)
	nsA, a := n.container(n.servers["a"], "web-a", netip.Addr{})
	nsA2, a2 := n.container(n.servers["a"], "web-a2", netip.Addr{})
	serveNamed(t, nsA, a.String()+":9000", "a")
	serveNamed(t, nsA2, a2.String()+":9000", "a2")
	privates := []*Private{n.privateOn(n.servers["a"])}
	ports := []v1.PublicPort{{Port: 30882, Protocol: "UDP", Address: vip, Target: 9000}}
	publishOn(t, n, privates, "r1", []netip.Addr{a}, ports)
	var packets net.PacketConn
	var err error
	inside(t, n.path("inet"), func() { packets, err = net.ListenPacket("udp4", ":0") })
	if err != nil {
		t.Fatal(err)
	}
	defer packets.Close()
	exchange := func() string {
		_, _ = packets.WriteTo([]byte("?"), net.UDPAddrFromAddrPort(netip.MustParseAddrPort(n.servers["a"].underlay+":30882")))
		_ = packets.SetReadDeadline(time.Now().Add(2 * time.Second))
		buffer := make([]byte, 8)
		read, _, _ := packets.ReadFrom(buffer)
		return string(buffer[:read])
	}
	if answer := exchange(); answer != "a" {
		t.Fatalf("UDP reached %q, want a", answer)
	}
	publishOn(t, n, privates, "r2", []netip.Addr{a2}, ports)
	if answer := exchange(); answer != "a2" {
		t.Fatalf("the same UDP port reached %q after a left, want a2", answer)
	}
}
