package netstack

import (
	"context"
	"net"
	"net/netip"
	"sync/atomic"
	"testing"
	"time"

	"github.com/miekg/dns"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

var (
	prodContainer    = netip.MustParseAddr("10.42.0.4")
	previewContainer = netip.MustParseAddr("10.42.0.9")
)

// upstream is a resolver on the loopback that answers example.com with 192.0.2.7 (TTL 60), nothing.example with
// NXDOMAIN (SOA minimum 600), and counts the queries it gets.
func upstream(t *testing.T) (string, *atomic.Int32) {
	t.Helper()
	var asked atomic.Int32
	connection, err := net.ListenPacket("udp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	server := &dns.Server{PacketConn: connection, Handler: dns.HandlerFunc(func(w dns.ResponseWriter, r *dns.Msg) {
		asked.Add(1)
		answer := new(dns.Msg)
		answer.SetReply(r)
		switch r.Question[0].Name {
		case "example.com.":
			record, _ := dns.NewRR("example.com. 60 IN A 192.0.2.7")
			answer.Answer = []dns.RR{record}
		default:
			answer.Rcode = dns.RcodeNameError
			soa, _ := dns.NewRR("example. 3600 IN SOA ns.example. host.example. 1 7200 900 1209600 600")
			answer.Ns = []dns.RR{soa}
		}
		_ = w.WriteMsg(answer)
	})}
	go func() { _ = server.ActivateAndServe() }()
	t.Cleanup(func() { _ = server.Shutdown() })
	return connection.LocalAddr().String(), &asked
}

func resolver(t *testing.T, upstreams ...string) (*Resolver, *time.Time) {
	t.Helper()
	table, subnet := &fakeTable{}, netip.MustParsePrefix("10.42.0.0/23")
	private := newPrivate(t, table, &subnet)
	document := compute()
	if outcome := private.Execute(context.Background(), item("r1"), &document); outcome.State != v1.ResultSucceeded {
		t.Fatal(outcome.Error)
	}
	now := time.Date(2026, 12, 7, 12, 0, 0, 0, time.UTC)
	containers := map[netip.Addr]string{prodContainer: prod, previewContainer: preview}
	return &Resolver{Lookup: private.Lookup, Subnet: func() (netip.Prefix, error) { return subnet, nil },
		Environment: func(address netip.Addr) (string, bool) {
			environment, ok := containers[address]
			return environment, ok
		},
		Upstreams: func() []string { return upstreams }, Wait: 10 * time.Millisecond,
		Now: func() time.Time { return now }}, &now
}

func ask(r *Resolver, source netip.Addr, name string, qtype uint16) *dns.Msg {
	query := new(dns.Msg)
	query.SetQuestion(name, qtype)
	return r.Answer(context.Background(), source, query)
}

func addressIn(t *testing.T, answer *dns.Msg) string {
	t.Helper()
	if answer.Rcode != dns.RcodeSuccess || len(answer.Answer) != 1 {
		t.Fatalf("answer %s with %d records", dns.RcodeToString[answer.Rcode], len(answer.Answer))
	}
	return answer.Answer[0].(*dns.A).A.String()
}

// Names resolve in their own Environment only, as svc-<appId> and as Stack aliases.
func TestPrivateNamesResolveInTheirOwnEnvironmentOnly(t *testing.T) {
	r, _ := resolver(t)
	cases := []struct {
		source netip.Addr
		name   string
		want   string
	}{
		{prodContainer, "web.", "10.43.0.1"},
		{prodContainer, "WEB.", "10.43.0.1"},
		{prodContainer, "svc-web.", "10.43.0.1"},
		{prodContainer, "db", "10.43.0.2"},
		{previewContainer, "web.", "10.43.0.3"},
		{previewContainer, "svc-web42.", "10.43.0.3"},
	}
	for _, c := range cases {
		if got := addressIn(t, ask(r, c.source, c.name, dns.TypeA)); got != c.want {
			t.Errorf("%s asking %s got %s, want %s", c.source, c.name, got, c.want)
		}
	}
	// A preview gets NXDOMAIN for production's names, and the other way round.
	for _, c := range []struct {
		source netip.Addr
		name   string
	}{{previewContainer, "db."}, {previewContainer, "svc-web."}, {prodContainer, "svc-web42."}, {prodContainer, "nope."}} {
		if answer := ask(r, c.source, c.name, dns.TypeA); answer.Rcode != dns.RcodeNameError || !answer.Authoritative {
			t.Errorf("%s asking %s: %s", c.source, c.name, dns.RcodeToString[answer.Rcode])
		}
	}
	// A private name has no IPv6 address: an empty answer, so the client uses the A record.
	if answer := ask(r, prodContainer, "web.", dns.TypeAAAA); answer.Rcode != dns.RcodeSuccess || len(answer.Answer) != 0 {
		t.Errorf("AAAA web: %s, %d records", dns.RcodeToString[answer.Rcode], len(answer.Answer))
	}
	if answer := ask(r, prodContainer, "web.", dns.TypeA); answer.Answer[0].Header().Ttl != privateTTL {
		t.Errorf("TTL %d", answer.Answer[0].Header().Ttl)
	}
}

func TestOnlyThisServersKnownContainersGetPrivateNames(t *testing.T) {
	r, _ := resolver(t)
	if answer := ask(r, netip.MustParseAddr("10.42.0.77"), "web.", dns.TypeA); answer.Rcode != dns.RcodeNameError {
		t.Errorf("an unknown container: %s", dns.RcodeToString[answer.Rcode])
	}
	for _, source := range []string{"10.42.2.3", "10.192.37.2", "203.0.113.9"} {
		if answer := ask(r, netip.MustParseAddr(source), "example.com.", dns.TypeA); answer.Rcode != dns.RcodeRefused {
			t.Errorf("%s: %s", source, dns.RcodeToString[answer.Rcode])
		}
	}
}

// Other names go to the host's resolvers, the first that answers, and their answers are kept for their TTL;
// a name that does not exist for its SOA's negative TTL, at most 30 seconds.
func TestOtherNamesAreForwardedAndCached(t *testing.T) {
	address, asked := upstream(t)
	r, now := resolver(t, "127.0.0.1:1", address)
	if got := addressIn(t, ask(r, previewContainer, "example.com.", dns.TypeA)); got != "192.0.2.7" {
		t.Fatalf("example.com: %s", got)
	}
	*now = now.Add(20 * time.Second)
	answer := ask(r, prodContainer, "Example.COM.", dns.TypeA)
	if asked.Load() != 1 || answer.Answer[0].Header().Ttl != 40 {
		t.Fatalf("the cached answer: asked %d times, TTL %d", asked.Load(), answer.Answer[0].Header().Ttl)
	}
	*now = now.Add(41 * time.Second)
	ask(r, prodContainer, "example.com.", dns.TypeA)
	if asked.Load() != 2 {
		t.Fatalf("an expired answer was kept: asked %d times", asked.Load())
	}
	for range 2 {
		if answer := ask(r, prodContainer, "nothing.example.", dns.TypeA); answer.Rcode != dns.RcodeNameError {
			t.Fatalf("nothing.example: %s", dns.RcodeToString[answer.Rcode])
		}
	}
	*now = now.Add(31 * time.Second)
	ask(r, prodContainer, "nothing.example.", dns.TypeA)
	if asked.Load() != 4 {
		t.Fatalf("the negative answer: asked %d times, want 4", asked.Load())
	}
}

func TestNoResolverAnsweringIsAServerFailure(t *testing.T) {
	r, _ := resolver(t, "127.0.0.1:1")
	if answer := ask(r, prodContainer, "example.com.", dns.TypeA); answer.Rcode != dns.RcodeServerFailure {
		t.Fatalf("%s", dns.RcodeToString[answer.Rcode])
	}
}
