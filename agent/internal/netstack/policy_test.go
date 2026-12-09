package netstack

import (
	"slices"
	"strings"
	"testing"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

// isolated is compute() with its isolation: production's web (ALLOW_ALL) with a Replica here and one on another
// Server and a task, its database (ENVIRONMENT_ONLY for web only, pooled, public) with its pooler, and a preview's web.
func isolated() v1.NetConfig {
	document := compute()
	public := 6543
	peers := []string{"web", "web42"}
	document.Isolation = v1.Isolation{
		Apps: []v1.TrafficRules{
			{App: "web", Environment: prod, Inbound: v1.TrafficAllowAll, Outbound: v1.TrafficAllowAll,
				Ports: []v1.OpenPort{{Port: 30882, Protocol: "UDP"}, {Port: 30882, Protocol: "TCP"}}, ProxyPorts: []int{}},
			{App: "db", Environment: prod, Inbound: v1.TrafficEnvironmentOnly, Outbound: v1.TrafficDenyAll,
				Peers: &peers, Ports: []v1.OpenPort{}, ProxyPorts: []int{5432},
				Pooler: &v1.Pooler{Ports: []int{6432, 6433}, Database: 5432, Public: &public}},
			{App: "web42", Environment: preview, Inbound: v1.TrafficAllowAll, Outbound: v1.TrafficAllowAll,
				Ports: []v1.OpenPort{}, ProxyPorts: []int{}},
		},
		Members: []v1.Member{
			{Address: "10.42.0.4", App: "web", Environment: prod, Role: v1.RoleApp},
			{Address: "10.42.2.3", App: "web", Environment: prod, Role: v1.RoleApp},
			{Address: "10.42.0.6", App: "web", Environment: prod, Role: v1.RoleTask},
			{Address: "10.42.0.5", App: "db", Environment: prod, Role: v1.RoleApp},
			{Address: "10.42.2.5", App: "db", Environment: prod, Role: v1.RolePooler},
			{Address: "10.42.0.9", App: "web42", Environment: preview, Role: v1.RoleApp},
		},
		Hosts:    []string{"10.42.2.1", "10.42.0.1"},
		Registry: []string{"10.42.0.1:5000"},
	}
	return document
}

func TestRenderPolicyGolden(t *testing.T) {
	local := []v1.Member{{Address: "10.42.0.20", App: "web42", Environment: preview, Role: v1.RoleBuild}}
	golden(t, "policy/compute.nft", RenderPolicy(isolated(), local))
	golden(t, "policy/empty.nft", RenderPolicy(v1.NetConfig{}, nil))
}

// TestTrafficRuleMatrix is the Traffic rules' matrix, case for case: who each rule admits (the proxy, the
// Environment, the Environment's poolers and backups for its database clients) and whether it reaches the resolver, the internet (every address but the
// excepted ranges) and its Environment.
func TestTrafficRuleMatrix(t *testing.T) {
	proxy := proxyRules("")
	environment := "ip saddr @e_" + prod + " return"
	clients := "ip saddr @c_" + prod + " return"
	for _, test := range []struct {
		rule            string
		admits          []string
		internet, local bool
	}{
		{v1.TrafficAllowAll, slices.Concat(proxy, []string{environment}), true, true},
		{v1.TrafficInternetOnly, slices.Concat(proxy, []string{clients}), true, false},
		{v1.TrafficEnvironmentOnly, []string{environment}, false, true},
		{v1.TrafficDenyAll, []string{clients}, false, false},
	} {
		t.Run(test.rule, func(t *testing.T) {
			rule := v1.TrafficRules{App: "web", Environment: prod, Inbound: test.rule, Outbound: test.rule}
			if got := inboundRules(rule); !slices.Equal(got, test.admits) {
				t.Errorf("inbound = %q, want %q", got, test.admits)
			}
			outbound := outboundRules(rule)
			if test.rule == v1.TrafficDenyAll {
				if len(outbound) != 0 {
					t.Errorf("DENY_ALL reaches %q", outbound)
				}
				return
			}
			if outbound[0] != dnsRule {
				t.Errorf("the first outbound rule is %q, not the resolver's", outbound[0])
			}
			if got := slices.Contains(outbound, internetRule); got != test.internet {
				t.Errorf("internet = %v, want %v", got, test.internet)
			}
			if got := slices.Contains(outbound, "ip daddr @e_"+prod+" return"); got != test.local {
				t.Errorf("Environment = %v, want %v", got, test.local)
			}
		})
	}
	want := []string{"0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12",
		"192.168.0.0/16", "224.0.0.0/4", "240.0.0.0/4"}
	if !slices.Equal(NotInternet, want) {
		t.Errorf("the internet leaves out %q, want %q", NotInternet, want)
	}
}

// With peers, the Environment is those Apps and their tasks, and the database clients are admitted whatever the rule;
// as a destination, those Apps and their poolers.
func TestTrafficRulePeers(t *testing.T) {
	peers := []string{"api"}
	for _, test := range []struct {
		rule   string
		admits []string
	}{
		{v1.TrafficAllowAll, slices.Concat(proxyRules(""), []string{"ip saddr @c_" + prod + " return",
			"ip saddr @a_api return", "ip saddr @t_api return"})},
		{v1.TrafficEnvironmentOnly, []string{"ip saddr @c_" + prod + " return", "ip saddr @a_api return",
			"ip saddr @t_api return"}},
	} {
		rule := v1.TrafficRules{App: "web", Environment: prod, Inbound: test.rule, Outbound: test.rule, Peers: &peers}
		if got := inboundRules(rule); !slices.Equal(got, test.admits) {
			t.Errorf("%s inbound = %q, want %q", test.rule, got, test.admits)
		}
		if got := outboundRules(rule); !slices.Contains(got, "ip daddr @a_api return") ||
			!slices.Contains(got, "ip daddr @p_api return") || slices.Contains(got, "ip daddr @e_"+prod+" return") {
			t.Errorf("%s outbound = %q", test.rule, got)
		}
	}
}

// Exposed ports admit anyone, once per protocol; a public database's port admits the proxy.
func TestTrafficRulePorts(t *testing.T) {
	rule := v1.TrafficRules{App: "web", Environment: prod, Inbound: v1.TrafficDenyAll, ProxyPorts: []int{5432},
		Ports: []v1.OpenPort{{Port: 300, Protocol: "TCP"}, {Port: 300, Protocol: "TCP"}, {Port: 30882, Protocol: "UDP"},
			{Port: 30882, Protocol: "TCP"}}}
	got := inboundRules(rule)
	for _, want := range []string{"ip saddr != 10.42.0.0/16 tcp dport 5432 return", "ip saddr @hosts tcp dport 5432 return",
		"tcp dport { 300, 30882 } return", "udp dport 30882 return"} {
		if !slices.Contains(got, want) {
			t.Errorf("inbound %q lacks %q", got, want)
		}
	}
}

// A peer in another Environment is dropped: nothing crosses Environments, whatever the document says.
func TestTrafficRulePeersStayInTheirEnvironment(t *testing.T) {
	ruleset := RenderPolicy(isolated(), nil)
	for _, chain := range []string{"in_db", "out_db", "pin_db"} {
		if body := chainOf(ruleset, chain); strings.Contains(body, "web42") {
			t.Errorf("production's database names the preview's web:\n%s", body)
		}
	}
	for _, want := range []string{
		"10.42.0.9 : jump out_web42", "10.42.0.9 : jump in_web42", // the preview's web
		"10.42.0.6 : jump out_web", "10.42.0.6 : drop", // a task admits nothing
		"10.42.2.5 : jump pout_db", "10.42.2.5 : jump pin_db", // the pooler
	} {
		if !strings.Contains(ruleset, want) {
			t.Errorf("the ruleset lacks %q", want)
		}
	}
}

func TestBuildsReachTheInternetAndTheRegistryOnly(t *testing.T) {
	ruleset := RenderPolicy(isolated(), []v1.Member{{Address: "10.42.0.20", App: "web", Environment: prod,
		Role: v1.RoleBuild}})
	for _, want := range []string{"10.42.0.20 : jump build_out", "10.42.0.20 : drop",
		"elements = { 10.42.0.1 . 5000 }"} {
		if !strings.Contains(ruleset, want) {
			t.Errorf("the ruleset lacks %q", want)
		}
	}
	if chain := chainOf(ruleset, "build_out"); strings.Contains(chain, "@e_") || strings.Contains(chain, "@a_") {
		t.Errorf("a build reaches an Environment:\n%s", chain)
	}
}

func chainOf(ruleset, name string) string {
	body := ruleset[strings.Index(ruleset, "\tchain "+name+" {"):]
	return body[:strings.Index(body, "}\n")]
}

func TestValidateIsolation(t *testing.T) {
	for name, change := range map[string]func(*v1.NetConfig){
		"an unknown rule":         func(d *v1.NetConfig) { d.Isolation.Apps[0].Inbound = "NAMESPACE_ONLY" },
		"an App given twice":      func(d *v1.NetConfig) { d.Isolation.Apps[1].App = "web" },
		"an ID that names no set": func(d *v1.NetConfig) { d.Isolation.Apps[0].App = "web;drop" },
		"a port out of range":     func(d *v1.NetConfig) { d.Isolation.Apps[0].Ports[0].Port = 70000 },
		"an unknown protocol":     func(d *v1.NetConfig) { d.Isolation.Apps[0].Ports[0].Protocol = "SCTP" },
		"a member outside":        func(d *v1.NetConfig) { d.Isolation.Members[0].Address = "10.43.0.4" },
		"a member twice":          func(d *v1.NetConfig) { d.Isolation.Members[1].Address = "10.42.0.4" },
		"an unknown role":         func(d *v1.NetConfig) { d.Isolation.Members[0].Role = "SIDECAR" },
		"a host that is no address": func(d *v1.NetConfig) {
			d.Isolation.Hosts[0] = "gateway"
		},
		"a registry without a port": func(d *v1.NetConfig) { d.Isolation.Registry[0] = "10.42.0.1" },
		"a pooler without ports":    func(d *v1.NetConfig) { d.Isolation.Apps[1].Pooler.Ports = []int{} },
	} {
		document := isolated()
		change(&document)
		if err := ValidateNet(document); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
	if err := ValidateNet(isolated()); err != nil {
		t.Fatal(err)
	}
}
