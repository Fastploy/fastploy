package netstack

import (
	"context"
	"errors"
	"flag"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	"github.com/fastploy/fastploy/agent/internal/statefile"
)

var update = flag.Bool("update", false, "rewrite the golden files of the rendered tables")

const (
	prod    = "cmenv000000000000000prod"
	preview = "cmenv0000000000000pr-42"
)

// compute is a Compute's document as the control plane writes it (network-plan.utils.ts): production's web with a
// Replica on this Server (10.42.0.0/23) and one on another, its database without a ready Replica, and a preview's web.
func compute() v1.NetConfig {
	return v1.NetConfig{Addresses: []v1.PrivateAddress{
		{Address: "10.43.0.3", App: "web42", Environment: preview, Names: []string{"svc-web42", "web"},
			Endpoints: []string{"10.42.0.9"}},
		{Address: "10.43.0.1", App: "web", Environment: prod, Names: []string{"svc-web", "web"},
			Endpoints: []string{"10.42.2.3", "10.42.0.4"}},
		{Address: "10.43.0.2", App: "db", Environment: prod, Names: []string{"db", "svc-db"}, Endpoints: []string{}},
	}, Isolation: v1.Isolation{Apps: []v1.TrafficRules{}, Members: []v1.Member{}, Hosts: []string{},
		Registry: []string{}}, Ports: []v1.PublicPort{}}
}

func golden(t *testing.T, name, got string) {
	t.Helper()
	path := filepath.Join("testdata", name)
	if *update {
		if err := os.WriteFile(path, []byte(got), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	want, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if got != string(want) {
		t.Fatalf("%s differs (go test -update rewrites it):\n%s", name, got)
	}
}

// The table for a Compute, on a Server with a subnet and on one without yet, and for no private address at all.
func TestTheTableTranslatesEachPrivateAddressToItsEndpoints(t *testing.T) {
	golden(t, "vip/compute.nft", RenderVIPs(compute(), netip.MustParsePrefix("10.42.0.0/23")))
	golden(t, "vip/no-subnet.nft", RenderVIPs(compute(), netip.Prefix{}))
	golden(t, "vip/empty.nft", RenderVIPs(v1.NetConfig{}, netip.MustParsePrefix("10.42.0.0/23")))
}

func TestOnlyThisServersEndpointsAreMarkedForTheHairpin(t *testing.T) {
	rendered := RenderVIPs(compute(), netip.MustParsePrefix("10.42.0.0/23"))
	for _, want := range []string{"ip saddr 10.42.0.4 meta mark set", "ip saddr 10.42.0.9 meta mark set"} {
		if !strings.Contains(rendered, want) {
			t.Errorf("no %q", want)
		}
	}
	if strings.Contains(rendered, "ip saddr 10.42.2.3") {
		t.Error("another Server's endpoint is marked")
	}
}

func TestTheDocumentIsRefusedWhenItCannotApplyAsWritten(t *testing.T) {
	cases := map[string]func(*v1.NetConfig){
		"outside the range":   func(d *v1.NetConfig) { d.Addresses[0].Address = "10.42.0.5" },
		"an address twice":    func(d *v1.NetConfig) { d.Addresses[1].Address = d.Addresses[0].Address },
		"an endpoint outside": func(d *v1.NetConfig) { d.Addresses[0].Endpoints = []string{"192.168.1.2"} },
		"a name not a label":  func(d *v1.NetConfig) { d.Addresses[0].Names = []string{"Web.example"} },
		"a name twice":        func(d *v1.NetConfig) { d.Addresses[2].Names = []string{"web"} },
		"no Environment":      func(d *v1.NetConfig) { d.Addresses[0].Environment = "" },
	}
	if err := ValidateNet(compute()); err != nil {
		t.Fatalf("a valid document was refused: %v", err)
	}
	for name, change := range cases {
		document := compute()
		change(&document)
		if err := ValidateNet(document); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}

func TestGoneNamesTheEndpointsNoAddressKeeps(t *testing.T) {
	after := compute()
	after.Addresses[1].Endpoints = []string{"10.42.0.4"}
	after.Addresses = after.Addresses[1:]
	gone := Gone(compute(), after)
	if len(gone) != 2 || gone[0] != netip.MustParseAddr("10.42.0.9") || gone[1] != netip.MustParseAddr("10.42.2.3") {
		t.Fatalf("gone: %v", gone)
	}
	// An endpoint another address still lists stays.
	after.Addresses[1].Endpoints = []string{"10.42.2.3", "10.42.0.9"}
	if gone := Gone(compute(), after); len(gone) != 0 {
		t.Fatalf("gone: %v", gone)
	}
}

type fakeTable struct {
	loads []string
	// live is the ruleset nft holds, empty once someone flushed it.
	live   string
	forgot [][]netip.Addr
	fail   error
}

func newPrivate(t *testing.T, table *fakeTable, subnet *netip.Prefix) *Private {
	return &Private{Directory: t.TempDir(), Subnet: func() (netip.Prefix, error) { return *subnet, nil },
		Load: func(_ context.Context, ruleset string) error {
			if table.fail != nil {
				return table.fail
			}
			table.loads = append(table.loads, ruleset)
			table.live = ruleset
			return nil
		},
		List: func(context.Context) (string, error) {
			if table.live == "" {
				return "", errors.New("No such file or directory")
			}
			return table.live, nil
		},
		Forget: func(gone []netip.Addr) error {
			table.forgot = append(table.forgot, gone)
			return nil
		}}
}

func item(revision string) v1.Work { return v1.Work{Kind: v1.KindNetConfig, Revision: &revision} }

// The document is kept, so a restarted Agent answers names and loads the table with the control plane away.
func TestTheKeptDocumentAppliesAtTheNextStart(t *testing.T) {
	table, subnet := &fakeTable{}, netip.MustParsePrefix("10.42.0.0/23")
	first := newPrivate(t, table, &subnet)
	document := compute()
	if outcome := first.Execute(context.Background(), item("r1"), &document); outcome.State != v1.ResultSucceeded {
		t.Fatalf("%+v", outcome)
	}
	info, err := os.Stat(filepath.Join(first.Directory, "config.json"))
	if err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("the document was not kept 0600: %v", err)
	}
	again := newPrivate(t, table, &subnet)
	again.Directory = first.Directory
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := again.Run(ctx, 1); err != nil {
		t.Fatal(err)
	}
	if address, ok := again.Lookup(prod, "web"); !ok || address != netip.MustParseAddr("10.43.0.1") {
		t.Fatalf("web in production: %s, %v", address, ok)
	}
	if address, _ := again.Lookup(preview, "web"); address != netip.MustParseAddr("10.43.0.3") {
		t.Fatalf("web in the preview: %s", address)
	}
	if _, ok := again.Lookup(preview, "db"); ok {
		t.Fatal("the preview resolves production's db")
	}
	if again.Revision() != "r1" || len(table.loads) != 2 {
		t.Fatalf("revision %q, %d loads", again.Revision(), len(table.loads))
	}
}

func TestTheTableLoadsAgainOnlyWhenItChanges(t *testing.T) {
	table, subnet := &fakeTable{}, netip.Prefix{}
	private := newPrivate(t, table, &subnet)
	document := compute()
	private.Execute(context.Background(), item("r1"), &document)
	private.Execute(context.Background(), item("r2"), &document)
	if len(table.loads) != 1 {
		t.Fatalf("%d loads for one table", len(table.loads))
	}
	// The mesh gives the Server its subnet: this Server's endpoints get the hairpin's mark.
	subnet = netip.MustParsePrefix("10.42.0.0/23")
	_ = private.keep(context.Background())
	if len(table.loads) != 2 || !strings.Contains(table.loads[1], "ip saddr 10.42.0.4") {
		t.Fatalf("the subnet did not load the table again: %d loads", len(table.loads))
	}
	// An endpoint removed: its UDP flows are forgotten.
	document.Addresses[1].Endpoints = []string{"10.42.0.4"}
	private.Execute(context.Background(), item("r3"), &document)
	if len(table.forgot) != 1 || len(table.forgot[0]) != 1 || table.forgot[0][0] != netip.MustParseAddr("10.42.2.3") {
		t.Fatalf("forgot %v", table.forgot)
	}
}

// Every DNS query of a container for another App reads the names, so a slow nft must not hold them back.
func TestNamesAreAnsweredWhileNftIsBusy(t *testing.T) {
	table, subnet := &fakeTable{}, netip.Prefix{}
	private := newPrivate(t, table, &subnet)
	document := compute()
	private.Execute(context.Background(), item("r1"), &document)
	busy, release := make(chan struct{}), make(chan struct{})
	list := private.List
	private.List = func(ctx context.Context) (string, error) {
		close(busy)
		<-release
		return list(ctx)
	}
	kept := make(chan error, 1)
	go func() { kept <- private.keep(context.Background()) }()
	<-busy
	answered := make(chan bool, 1)
	go func() {
		_, ok := private.Lookup(prod, "web")
		answered <- ok && private.Revision() == "r1"
	}()
	select {
	case ok := <-answered:
		if !ok {
			t.Error("web did not resolve")
		}
	case <-time.After(5 * time.Second):
		t.Error("a name waited for nft")
	}
	close(release)
	if err := <-kept; err != nil {
		t.Fatal(err)
	}
}

// A name resolves only once the table translates its address.
func TestANameResolvesOnceItsTableIsLoaded(t *testing.T) {
	table, subnet := &fakeTable{}, netip.Prefix{}
	private := newPrivate(t, table, &subnet)
	load, early := private.Load, false
	private.Load = func(ctx context.Context, ruleset string) error {
		_, early = private.Lookup(prod, "web")
		return load(ctx, ruleset)
	}
	document := compute()
	private.Execute(context.Background(), item("r1"), &document)
	if _, ok := private.Lookup(prod, "web"); !ok || early {
		t.Fatalf("web resolved before its table loaded: %v, after: %v", early, ok)
	}
}

// `nft flush ruleset` takes the Apps' private addresses, Traffic rules and public ports with it: the Agent puts them
// back, tries again while it cannot, and leaves tables that are there alone.
func TestFlushedOrChangedTablesAreLoadedAgain(t *testing.T) {
	table, subnet := &fakeTable{}, netip.MustParsePrefix("10.42.0.0/23")
	private := newPrivate(t, table, &subnet)
	if err := private.keep(t.Context()); err != nil || len(table.loads) != 0 {
		t.Fatalf("%d loads before any document: %v", len(table.loads), err)
	}
	document := compute()
	private.Execute(t.Context(), item("r1"), &document)
	if err := private.keep(t.Context()); err != nil || len(table.loads) != 1 {
		t.Fatalf("%d loads for tables that are there: %v", len(table.loads), err)
	}
	for loads, live := range []string{"", "table ip fastploy_vip {}"} {
		table.live = live
		if err := private.keep(t.Context()); err != nil || len(table.loads) != loads+2 || table.live != table.loads[0] {
			t.Fatalf("live %q was not replaced: %d loads, %v", live, len(table.loads), err)
		}
	}
	table.live, table.fail = "", errors.New("nft is gone")
	if err := private.keep(t.Context()); err == nil {
		t.Fatal("no error from a table that could not be loaded")
	}
	table.fail = nil
	if err := private.keep(t.Context()); err != nil || table.live != table.loads[0] {
		t.Fatalf("did not try again: %v", err)
	}
}

func TestATableNftRefusesFailsTheItem(t *testing.T) {
	table, subnet := &fakeTable{fail: errors.New("syntax error")}, netip.Prefix{}
	private := newPrivate(t, table, &subnet)
	document := compute()
	if outcome := private.Execute(context.Background(), item("r1"), &document); outcome.State != v1.ResultFailed ||
		!strings.Contains(outcome.Error, "syntax error") {
		t.Fatalf("%+v", outcome)
	}
	document.Addresses[0].Address = "192.0.2.1"
	if outcome := private.Execute(context.Background(), item("r2"), &document); outcome.State != v1.ResultFailed {
		t.Fatalf("an invalid document: %+v", outcome)
	}
}

// Every document the control plane's planner writes (testdata/net, the golden files of
// src/server/runtime/network-plan.utils.unit.spec.ts) is one the Agent takes.
func TestTheAgentTakesThePlannersDocuments(t *testing.T) {
	files, err := filepath.Glob(filepath.Join("testdata", "net", "*.json"))
	if err != nil || len(files) == 0 {
		t.Fatalf("%d golden documents: %v", len(files), err)
	}
	for _, file := range files {
		data, err := os.ReadFile(file)
		if err != nil {
			t.Fatal(err)
		}
		var document v1.NetConfig
		if err := v1.Decode(data, &document); err != nil {
			t.Fatalf("%s: %v", file, err)
		}
		if err := ValidateNet(document); err != nil {
			t.Fatalf("%s: %v", file, err)
		}
	}
}

// Images of the Compute's registry are pulled where the document says it answers now.
func TestTheRegistryIsWhereTheDocumentSaysItAnswers(t *testing.T) {
	table, subnet := &fakeTable{}, netip.Prefix{}
	private := newPrivate(t, table, &subnet)
	if private.Registry() != "" {
		t.Fatal("a registry before any document")
	}
	document := compute()
	document.Isolation.Registry = []string{"10.192.0.5:5000"}
	if outcome := private.Execute(context.Background(), item("r1"), &document); outcome.State != v1.ResultSucceeded {
		t.Fatalf("%+v", outcome)
	}
	if got := private.Registry(); got != "10.192.0.5:5000" {
		t.Fatalf("the registry answers at %q", got)
	}
	document.Isolation.Registry = []string{}
	if outcome := private.Execute(context.Background(), item("r2"), &document); outcome.State != v1.ResultSucceeded {
		t.Fatalf("%+v", outcome)
	}
	if private.Registry() != "" {
		t.Fatal("a registry the document no longer names")
	}
}

// The lease's takeover set is known only from a loaded document: a missing or unreadable one leaves it unknown, which
// fences, never empty, which would make a one-Server Compute.
func TestTheTakeoverSetIsKnownOnlyFromALoadedDocument(t *testing.T) {
	table, subnet := &fakeTable{}, netip.MustParsePrefix("10.42.0.0/23")
	missing := newPrivate(t, table, &subnet)
	if err := missing.LoadKept(context.Background()); err != nil {
		t.Fatal(err)
	}
	if _, _, loaded := missing.Takeover(); loaded {
		t.Fatal("no document on disk, yet the takeover set is known")
	}

	unreadable := newPrivate(t, table, &subnet)
	if err := os.WriteFile(filepath.Join(unreadable.Directory, "config.json"), []byte("{not json"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := unreadable.LoadKept(context.Background()); err == nil {
		t.Fatal("an unreadable document loaded")
	}
	if _, _, loaded := unreadable.Takeover(); loaded {
		t.Fatal("an unreadable document made the takeover set known")
	}

	kept := newPrivate(t, table, &subnet)
	document := compute()
	if outcome := kept.Execute(context.Background(), item("r1"), &document); outcome.State != v1.ResultSucceeded {
		t.Fatalf("%+v", outcome)
	}
	again := newPrivate(t, table, &subnet)
	again.Directory = kept.Directory
	// Loaded at once, before Run: the Agent loads it before the lease, Cron and the probes start.
	if err := again.LoadKept(context.Background()); err != nil {
		t.Fatal(err)
	}
	if servers, _, loaded := again.Takeover(); !loaded || len(servers) != len(document.Servers) {
		t.Fatalf("the kept document's Servers: %v, loaded %v", servers, loaded)
	}
}

// A damaged document keeps the tables' loop running: the one the control plane sends next is applied, and kept loaded
// when someone flushes its table.
func TestTheTablesAreKeptOnceADamagedDocumentIsReplaced(t *testing.T) {
	for name, damaged := range map[string]string{"empty": "", "truncated": `{"revision":"r1","docum`,
		"garbage": strings.Repeat("\x00", 64)} {
		t.Run(name, func(t *testing.T) {
			table, subnet := &fakeTable{}, netip.MustParsePrefix("10.42.0.0/23")
			private := newPrivate(t, table, &subnet)
			if err := os.WriteFile(private.Path(), []byte(damaged), 0o600); err != nil {
				t.Fatal(err)
			}
			if _, err := private.Kept(); !errors.Is(err, statefile.ErrDamaged) {
				t.Fatalf("kept: %v", err)
			}
			ctx, cancel := context.WithCancel(context.Background())
			cancel()
			if err := private.Run(ctx, 1); err != nil {
				t.Fatalf("the loop ended: %v", err)
			}
			document := compute()
			if outcome := private.Execute(context.Background(), item("r1"), &document); outcome.State != v1.ResultSucceeded {
				t.Fatalf("%+v", outcome)
			}
			if kept, err := private.Kept(); err != nil || kept.Revision != "r1" || table.live == "" {
				t.Fatalf("kept %+v, %v, live %q", kept, err, table.live)
			}
		})
	}
}

// withServers is the document of a Compute of two Servers that lets members in.
func withServers(members ...v1.Member) v1.NetConfig {
	document := compute()
	document.Servers = []v1.LeaseMember{{Server: "s1", Address: "10.201.0.1"}, {Server: "s2", Address: "10.201.0.2"}}
	document.Isolation.Members = append(document.Isolation.Members, members...)
	return document
}

func TestAContainerIsAdmittedOnceTheDocumentHoldsItAsItWasMade(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		subnet := netip.MustParsePrefix("10.42.0.0/23")
		private := newPrivate(t, &fakeTable{}, &subnet)
		first := withServers()
		private.Execute(t.Context(), item("r1"), &first)
		member := v1.Member{App: "web", Environment: prod, Role: v1.RoleTask}
		if err := private.Admit(t.Context(), netip.MustParseAddr("10.42.0.7"), member); err != nil {
			t.Fatal(err)
		}
		admitted := make(chan struct{})
		go func() {
			private.Admitted(t.Context(), "10.42.0.7")
			close(admitted)
		}()
		waits := func(why string) {
			t.Helper()
			synctest.Wait()
			select {
			case <-admitted:
				t.Fatal(why)
			default:
			}
		}
		waits("no document holds the container")
		member.Address = "10.42.0.7"
		another := member
		another.App = "db"
		second := withServers(another)
		private.Execute(t.Context(), item("r2"), &second)
		waits("the document holds the address for another App")
		third := withServers(member)
		private.Execute(t.Context(), item("r3"), &third)
		<-admitted
	})
}

func TestAContainerWaitsForNobodyWhereNoOtherServerIsKnown(t *testing.T) {
	subnet := netip.MustParsePrefix("10.42.0.0/23")
	private := newPrivate(t, &fakeTable{}, &subnet)
	member := v1.Member{App: "web", Environment: prod, Role: v1.RoleTask}
	admit := func() {
		t.Helper()
		if err := private.Admit(t.Context(), netip.MustParseAddr("10.42.0.7"), member); err != nil {
			t.Fatal(err)
		}
	}
	admit()
	private.Admitted(t.Context(), "10.42.0.7")
	alone := withServers()
	alone.Servers = alone.Servers[:1]
	private.Execute(t.Context(), item("r1"), &alone)
	admit()
	private.Admitted(t.Context(), "10.42.0.7")
}

func TestTheWaitForTheOtherServersEndsWithItsContext(t *testing.T) {
	subnet := netip.MustParsePrefix("10.42.0.0/23")
	private := newPrivate(t, &fakeTable{}, &subnet)
	document := withServers()
	private.Execute(t.Context(), item("r1"), &document)
	if err := private.Admit(t.Context(), netip.MustParseAddr("10.42.0.7"),
		v1.Member{App: "web", Environment: prod, Role: v1.RoleTask}); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	private.Admitted(ctx, "10.42.0.7")
}
