//go:build integration && linux

package netstack

import (
	"context"
	"fmt"
	"net/netip"
	"testing"
	"time"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

// The Traffic rules on the three Servers of netstack_integration_test.go, each with the real
// ip fastploy_policy table in its namespace, and containers of a production and a preview Environment on them. Every
// check is a TCP connection; one the rules refuse is dropped, so it times out.

// policyCase is a container of the matrix: where it runs, its App, Environment, role and rules.
type policyCase struct {
	server, id, app, environment, role string
	inbound, outbound                  string
	peers                              *[]string
}

func TestIntegrationTrafficRulesMatrix(t *testing.T) {
	n := newNetwork(t)
	webOnly := []string{"web"}
	cases := []policyCase{
		{"a", "web", "web", prod, v1.RoleApp, v1.TrafficAllowAll, v1.TrafficAllowAll, nil},
		{"a", "db", "db", prod, v1.RoleApp, v1.TrafficEnvironmentOnly, v1.TrafficEnvironmentOnly, &webOnly},
		{"a", "pr-web", "pr-web", preview, v1.RoleApp, v1.TrafficAllowAll, v1.TrafficAllowAll, nil},
		{"b", "api", "api", prod, v1.RoleApp, v1.TrafficAllowAll, v1.TrafficAllowAll, nil},
		{"b", "pr-api", "pr-api", preview, v1.RoleApp, v1.TrafficAllowAll, v1.TrafficAllowAll, nil},
		{"b", "inet-only", "inet-only", prod, v1.RoleApp, v1.TrafficInternetOnly, v1.TrafficInternetOnly, nil},
		{"c", "deny", "deny", prod, v1.RoleApp, v1.TrafficDenyAll, v1.TrafficDenyAll, nil},
		{"c", "task", "web", prod, v1.RoleTask, "", "", nil},
		{"c", "build", "web", prod, v1.RoleBuild, "", "", nil},
	}
	namespaces, addresses := map[string]string{}, map[string]netip.Addr{}
	document := v1.NetConfig{Addresses: []v1.PrivateAddress{}, Isolation: v1.Isolation{Apps: []v1.TrafficRules{},
		Members: []v1.Member{}, Registry: []string{n.servers["a"].mesh + ":5000"}}, Ports: []v1.PublicPort{}}
	for _, c := range cases {
		namespace, address := n.container(n.servers[c.server], c.id, netip.Addr{})
		namespaces[c.id], addresses[c.id] = namespace, address
		listen(t, namespace, address.String()+":8080")
		document.Isolation.Members = append(document.Isolation.Members, v1.Member{Address: address.String(),
			App: c.app, Environment: c.environment, Role: c.role})
		if c.role == v1.RoleApp {
			document.Isolation.Apps = append(document.Isolation.Apps, v1.TrafficRules{App: c.app,
				Environment: c.environment, Inbound: c.inbound, Outbound: c.outbound, Peers: c.peers,
				Ports: []v1.OpenPort{}, ProxyPorts: []int{}})
		}
	}
	for _, s := range n.servers {
		document.Isolation.Hosts = append(document.Isolation.Hosts, Gateway(netip.MustParsePrefix(s.subnet)).String())
	}
	// A container the document does not know, and listeners on the internet and on Server a's mesh address.
	stranger, _ := n.container(n.servers["b"], "stranger", netip.Addr{})
	listen(t, n.path("inet"), internet+":8080")
	listen(t, n.path("a"), n.servers["a"].mesh+":8080")
	listen(t, n.path("a"), n.servers["a"].mesh+":5000")
	privates := map[string]*Private{}
	for name, s := range n.servers {
		privates[name] = n.privateOn(s)
		copied := document
		if outcome := privates[name].Execute(context.Background(), item("r1"), &copied); outcome.State != v1.ResultSucceeded {
			t.Fatalf("Server %s: %s", name, outcome.Error)
		}
	}
	to := func(id string) string { return addresses[id].String() + ":8080" }
	host := func(name string) string { return n.path(name) }
	for _, check := range []struct {
		what, from, to string
		reaches        bool
	}{
		{"production reaches production on another Server", namespaces["web"], to("api"), true},
		{"production reaches production on its own Server", namespaces["api"], to("inet-only"), false},
		{"a preview cannot reach production on its Server", namespaces["pr-web"], to("web"), false},
		{"a preview cannot reach production on another Server", namespaces["pr-api"], to("web"), false},
		{"production cannot reach a preview on its Server", namespaces["web"], to("pr-web"), false},
		{"production cannot reach a preview on another Server", namespaces["api"], to("pr-web"), false},
		{"a preview reaches its own Environment", namespaces["pr-api"], to("pr-web"), true},
		{"the database admits its peer", namespaces["web"], to("db"), true},
		{"the database refuses another App of its Environment", namespaces["api"], to("db"), false},
		{"ENVIRONMENT_ONLY reaches its peer", namespaces["db"], to("web"), true},
		{"ENVIRONMENT_ONLY does not reach the internet", namespaces["db"], internet + ":8080", false},
		{"ALLOW_ALL reaches the internet", namespaces["web"], internet + ":8080", true},
		{"ALLOW_ALL does not reach a private range", namespaces["web"], n.servers["a"].mesh + ":8080", false},
		{"INTERNET_ONLY reaches the internet", namespaces["inet-only"], internet + ":8080", true},
		{"INTERNET_ONLY does not reach its Environment", namespaces["inet-only"], to("web"), false},
		{"DENY_ALL reaches nothing", namespaces["deny"], internet + ":8080", false},
		{"DENY_ALL admits nobody", namespaces["web"], to("deny"), false},
		{"a task reaches what its App reaches", namespaces["task"], to("api"), true},
		{"nothing reaches a task", namespaces["web"], to("task"), false},
		{"a build reaches the internet", namespaces["build"], internet + ":8080", true},
		{"a build reaches the registry", namespaces["build"], n.servers["a"].mesh + ":5000", true},
		{"a build does not reach a private range", namespaces["build"], n.servers["a"].mesh + ":8080", false},
		{"a build does not reach its App's Environment", namespaces["build"], to("web"), false},
		{"nothing reaches a build", namespaces["web"], to("build"), false},
		{"a container without an identity reaches nothing", stranger, to("api"), false},
		{"the proxy on the Server reaches ALLOW_ALL", host("a"), to("web"), true},
		{"the proxy on another Server reaches ALLOW_ALL", host("c"), to("web"), true},
		{"the proxy reaches INTERNET_ONLY", host("b"), to("inet-only"), true},
		{"the proxy does not reach ENVIRONMENT_ONLY", host("a"), to("db"), false},
		{"the proxy does not reach DENY_ALL", host("c"), to("deny"), false},
	} {
		check := check
		// The first packets over the mesh wait for WireGuard's handshakes, so an allowed connection is retried.
		var answer string
		var err error
		deadline := time.Now().Add(20 * time.Second)
		for {
			answer, err = dial(t, check.from, check.to, []byte("x"))
			if err == nil || !check.reaches || time.Now().After(deadline) {
				break
			}
		}
		if reached := err == nil; reached != check.reaches {
			t.Errorf("%s: reached %v (%q, %v)", check.what, reached, answer, err)
		}
	}

	// A container the Agent admits before its process runs holds its rules at once, before any new document.
	late, address := n.container(n.servers["a"], "late", netip.Addr{})
	if err := privates["a"].Admit(context.Background(), address, v1.Member{App: "pr-web", Environment: preview,
		Role: v1.RoleApp}); err != nil {
		t.Fatal(err)
	}
	if _, err := dial(t, late, to("pr-web"), []byte("x")); err != nil {
		t.Errorf("an admitted preview container does not reach its Environment: %v", err)
	}
	if answer, err := dial(t, late, to("web"), []byte("x")); err == nil {
		t.Errorf("an admitted preview container reached production: %q", answer)
	}
	_ = fmt.Sprint
}
