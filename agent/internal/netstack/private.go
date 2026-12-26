package netstack

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"net/netip"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sync"
	"time"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	"github.com/fastploy/fastploy/agent/internal/statefile"
	"github.com/fastploy/fastploy/agent/internal/work"
)

// privateName is a name a private address answers to: a DNS label, lowercase.
var privateName = regexp.MustCompile(`^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$`)

var (
	privateRange   = netip.MustParsePrefix(PrivateRange)
	containerRange = netip.MustParsePrefix("10.42.0.0/16")
)

// AppliedNet is the network document as the Agent keeps it: the revision and the document.
type AppliedNet struct {
	Revision string       `json:"revision"`
	Document v1.NetConfig `json:"document"`
}

// Private is the Server's private addresses and names: the network document kept on disk, its addresses translated by
// the table RenderVIPs makes, and its names for the resolver. The document on disk applies at the Agent's start, so
// both work with the control plane away and after a reboot.
type Private struct {
	// Directory keeps the document, config.json (0600).
	Directory string
	// Subnet is the Server's container subnet: the endpoints in it are this Server's containers.
	Subnet func() (netip.Prefix, error)
	// Load loads a ruleset with nft -f, and List reads its tables back; Forget deletes the UDP flows translated to
	// endpoints the document dropped.
	Load   func(ctx context.Context, ruleset string) error
	List   func(ctx context.Context) (string, error)
	Forget func(gone []netip.Addr) error

	// loading makes changes to the tables one at a time; it guards loaded and listed. nft can take seconds, so nothing
	// a container's DNS query or the lease reads waits for it: mu guards that, and is never held while nft runs.
	loading sync.Mutex
	mu      sync.Mutex
	applied *AppliedNet
	names   map[string]map[string]netip.Addr
	// local are the containers this Server started, by address, whose identities the document may not hold yet.
	local map[netip.Addr]v1.Member
	// changed is closed once the next document is applied (Admitted); nil while nobody waits.
	changed chan struct{}
	// loaded is the ruleset last loaded, so the tables are loaded again only when it changes, and listed is what nft
	// listed right after, which shows when the live tables are gone or changed (keep).
	loaded, listed string
}

// SystemPrivate is the running Server's: the document in /var/lib/fastploy/net, nft and conntrack in the Agent's own
// network namespace.
func SystemPrivate(stack *Stack) *Private {
	return &Private{Directory: "/var/lib/fastploy/net", Subnet: stack.Subnet, Load: LoadRuleset(""),
		List: ListTables(""), Forget: ForgetUDP("")}
}

// Path is the document's file.
func (p *Private) Path() string { return filepath.Join(p.Directory, "config.json") }

// ValidateNet refuses a document the Agent cannot apply as written: a private address outside 10.43.0.0/16 or given
// twice, an endpoint outside the container network, a name that is not a DNS label, a name given twice in one
// Environment, isolation it cannot render (validateIsolation), or a public port it cannot publish (validatePorts).
func ValidateNet(document v1.NetConfig) error {
	addresses := map[netip.Addr]bool{}
	names := map[[2]string]bool{}
	for _, entry := range document.Addresses {
		address, err := netip.ParseAddr(entry.Address)
		if err != nil || !address.Is4() || !privateRange.Contains(address) {
			return fmt.Errorf("the private address %q is not in %s", entry.Address, PrivateRange)
		}
		if addresses[address] {
			return fmt.Errorf("the private address %s is given twice", address)
		}
		addresses[address] = true
		if entry.App == "" || entry.Environment == "" {
			return fmt.Errorf("the private address %s has no App or Environment", address)
		}
		for _, endpoint := range entry.Endpoints {
			if ip, err := netip.ParseAddr(endpoint); err != nil || !ip.Is4() || !containerRange.Contains(ip) {
				return fmt.Errorf("the endpoint %q of %s is not a container's address", endpoint, address)
			}
		}
		for _, name := range entry.Names {
			if !privateName.MatchString(name) {
				return fmt.Errorf("the name %q of %s is not a DNS label", name, address)
			}
			key := [2]string{entry.Environment, name}
			if names[key] {
				return fmt.Errorf("the name %s is given twice in Environment %s", name, entry.Environment)
			}
			names[key] = true
		}
	}
	if err := validateIsolation(document.Isolation); err != nil {
		return err
	}
	if err := validatePorts(document); err != nil {
		return err
	}
	return validateTakeover(document)
}

// recordID is an App or Environment ID as the Traffic rules' sets and chains are named after it.
var recordID = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$`)

var (
	trafficRules = []string{v1.TrafficAllowAll, v1.TrafficInternetOnly, v1.TrafficEnvironmentOnly, v1.TrafficDenyAll}
	memberRoles  = []string{v1.RoleApp, v1.RoleTask, v1.RolePooler, v1.RoleBackup, v1.RoleBuild}
)

// validateIsolation refuses an App or Environment ID that cannot name a set, an unknown rule or role, a port outside 1
// to 65535, a protocol but TCP or UDP, an App given twice, a container outside the container network or given twice,
// a host that is not an IPv4 address, and a registry that is not an IPv4 address and port.
func validateIsolation(isolation v1.Isolation) error {
	apps := map[string]bool{}
	for _, rule := range isolation.Apps {
		if err := validateRule(rule); err != nil {
			return fmt.Errorf("the Traffic rules of %q: %w", rule.App, err)
		}
		if apps[rule.App] {
			return fmt.Errorf("the Traffic rules of %s are given twice", rule.App)
		}
		apps[rule.App] = true
	}
	members := map[string]bool{}
	for _, member := range isolation.Members {
		if err := validateMember(member); err != nil {
			return err
		}
		if members[member.Address] {
			return fmt.Errorf("the container %s is given twice", member.Address)
		}
		members[member.Address] = true
	}
	for _, host := range isolation.Hosts {
		if address, err := netip.ParseAddr(host); err != nil || !address.Is4() {
			return fmt.Errorf("the host %q is not an IPv4 address", host)
		}
	}
	for _, registry := range isolation.Registry {
		if address, err := netip.ParseAddrPort(registry); err != nil || !address.Addr().Is4() || address.Port() == 0 {
			return fmt.Errorf("the registry %q is not an IPv4 address and port", registry)
		}
	}
	return nil
}

func validateRule(rule v1.TrafficRules) error {
	if !recordID.MatchString(rule.App) || !recordID.MatchString(rule.Environment) {
		return errors.New("its App or Environment is not an ID")
	}
	if !slices.Contains(trafficRules, rule.Inbound) || !slices.Contains(trafficRules, rule.Outbound) {
		return fmt.Errorf("%q or %q is not a Traffic rule", rule.Inbound, rule.Outbound)
	}
	if rule.Peers != nil {
		for _, peer := range *rule.Peers {
			if !recordID.MatchString(peer) {
				return fmt.Errorf("the peer %q is not an ID", peer)
			}
		}
	}
	ports := slices.Clone(rule.ProxyPorts)
	for _, port := range rule.Ports {
		if port.Protocol != "TCP" && port.Protocol != "UDP" {
			return fmt.Errorf("the protocol %q is neither TCP nor UDP", port.Protocol)
		}
		ports = append(ports, port.Port)
	}
	if rule.Pooler != nil {
		ports = append(ports, rule.Pooler.Database)
		ports = append(ports, rule.Pooler.Ports...)
		if len(rule.Pooler.Ports) == 0 {
			return errors.New("its pooler serves no port")
		}
		if rule.Pooler.Public != nil {
			ports = append(ports, *rule.Pooler.Public)
		}
	}
	for _, port := range ports {
		if port < 1 || port > 65535 {
			return fmt.Errorf("the port %d is not one", port)
		}
	}
	return nil
}

func validateMember(member v1.Member) error {
	if address, err := netip.ParseAddr(member.Address); err != nil || !address.Is4() || !containerRange.Contains(address) {
		return fmt.Errorf("the container %q is not on the container network", member.Address)
	}
	if !recordID.MatchString(member.App) || !recordID.MatchString(member.Environment) {
		return fmt.Errorf("the container %s has no App or Environment ID", member.Address)
	}
	if !slices.Contains(memberRoles, member.Role) {
		return fmt.Errorf("the container %s has the unknown role %q", member.Address, member.Role)
	}
	return nil
}

// validateTakeover refuses a Server named twice or without an IPv4 wg0 address, and a moved workload without a name,
// a Server it moved from, or a valid epoch.
func validateTakeover(document v1.NetConfig) error {
	servers := map[string]bool{}
	for _, member := range document.Servers {
		if address, err := netip.ParseAddr(member.Address); member.Server == "" || err != nil || !address.Is4() {
			return fmt.Errorf("the Server %q has no wg0 address %q", member.Server, member.Address)
		}
		if servers[member.Server] {
			return fmt.Errorf("the Server %s is given twice", member.Server)
		}
		servers[member.Server] = true
	}
	for _, moved := range document.Moved {
		if moved.Workload == "" || moved.From == "" || moved.Epoch < 0 {
			return fmt.Errorf("the moved workload %q from %q at epoch %d is not one", moved.Workload, moved.From, moved.Epoch)
		}
	}
	return nil
}

// Takeover is the applied document's Servers with the Apps role and its moved workloads, and false while no document
// is loaded: the lease's Net.
func (p *Private) Takeover() ([]v1.LeaseMember, []v1.MovedWorkload, bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.applied == nil {
		return nil, nil, false
	}
	return p.applied.Document.Servers, p.applied.Document.Moved, true
}

// Execute is the net.config executor: the document is checked, kept on disk, and applied; a table nft refuses fails
// the item, and the document stays kept, so the next start or document tries again.
func (p *Private) Execute(ctx context.Context, item v1.Work, payload any) work.Outcome {
	document := *payload.(*v1.NetConfig)
	if err := ValidateNet(document); err != nil {
		return work.Failed(err)
	}
	if document.Servers == nil {
		document.Servers = []v1.LeaseMember{}
	}
	if document.Moved == nil {
		document.Moved = []v1.MovedWorkload{}
	}
	applied := AppliedNet{Revision: *item.Revision, Document: document}
	data, err := v1.Encode(applied)
	if err != nil {
		return work.Failed(err)
	}
	if err := os.MkdirAll(p.Directory, 0o700); err != nil {
		return work.Failed(err)
	}
	if err := statefile.Write(p.Path(), data, 0o600); err != nil {
		return work.Failed(fmt.Errorf("the network document was not kept: %w", err))
	}
	// The kept copy, which shares nothing with the payload.
	var kept AppliedNet
	if err := v1.Decode(data, &kept); err != nil {
		return work.Failed(err)
	}
	if err := p.apply(ctx, kept); err != nil {
		return work.Failed(err)
	}
	endpoints := 0
	for _, address := range document.Addresses {
		endpoints += len(address.Endpoints)
	}
	return work.Outcome{State: v1.ResultSucceeded, Output: fmt.Sprintf(
		"Network revision %s applied: %d private addresses, %d endpoints, %d public ports.", applied.Revision,
		len(document.Addresses), endpoints, len(document.Ports))}
}

// apply loads the document's tables, then makes its names the resolver's, so a name never resolves to an address
// nothing translates yet, and forgets the UDP flows to endpoints it dropped.
func (p *Private) apply(ctx context.Context, applied AppliedNet) error {
	names := map[string]map[string]netip.Addr{}
	for _, entry := range applied.Document.Addresses {
		if names[entry.Environment] == nil {
			names[entry.Environment] = map[string]netip.Addr{}
		}
		for _, name := range entry.Names {
			names[entry.Environment][name] = netip.MustParseAddr(entry.Address)
		}
	}
	p.loading.Lock()
	defer p.loading.Unlock()
	before := v1.NetConfig{}
	if kept := p.document(); kept != nil {
		before = kept.Document
	}
	err := p.sync(ctx, &applied)
	p.publish(applied, names)
	if err != nil {
		return err
	}
	if gone := Gone(before, applied.Document); len(gone) > 0 && p.Forget != nil {
		if err := p.Forget(gone); err != nil {
			slog.Warn("UDP flows to removed endpoints were not forgotten", "error", err)
		}
	}
	return nil
}

// publish makes the document the applied one, also when its tables did not load: keep tries those again.
func (p *Private) publish(applied AppliedNet, names map[string]map[string]netip.Addr) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.applied, p.names = &applied, names
	if p.changed != nil {
		close(p.changed)
		p.changed = nil
	}
}

// document is the applied document, nil before the first.
func (p *Private) document() *AppliedNet {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.applied
}

// Admit gives a container its identity before its process runs (a Replica's, a task's or a build's), so its Traffic
// rules hold from its first packet rather than from the next network document: the table is loaded at once. An
// address another container held before takes the new identity.
func (p *Private) Admit(ctx context.Context, address netip.Addr, member v1.Member) error {
	member.Address = address.String()
	if err := validateMember(member); err != nil {
		return err
	}
	p.loading.Lock()
	defer p.loading.Unlock()
	p.mu.Lock()
	if p.local == nil {
		p.local = map[netip.Addr]v1.Member{}
	}
	p.local[address] = member
	p.mu.Unlock()
	return p.sync(ctx, p.document())
}

// Admitted waits until the applied document holds the admitted container at address, or ctx ends. The Compute's other
// Servers get the document as this one does, so they let the container in by then, or a moment later, which TCP
// outlasts. On a Compute of one Server, and before any document, nobody else has to.
func (p *Private) Admitted(ctx context.Context, address string) {
	container, err := netip.ParseAddr(address)
	if err != nil {
		return
	}
	for {
		p.mu.Lock()
		_, unknown := p.local[container]
		if !unknown || p.applied == nil || len(p.applied.Document.Servers) < 2 {
			p.mu.Unlock()
			return
		}
		if p.changed == nil {
			p.changed = make(chan struct{})
		}
		changed := p.changed
		p.mu.Unlock()
		select {
		case <-ctx.Done():
			return
		case <-changed:
		}
	}
}

// sync loads the tables for the document, the containers admitted and the Server's subnet when they differ from the
// ones loaded. Before any document nothing is loaded: no container has an identity to hold. Callers hold p.loading.
func (p *Private) sync(ctx context.Context, applied *AppliedNet) error {
	if applied == nil {
		return nil
	}
	subnet, err := p.Subnet()
	if err != nil {
		return err
	}
	document := applied.Document
	ruleset := RenderVIPs(document, subnet) + RenderPolicy(document, p.localMembers(document)) +
		RenderPorts(document, subnet)
	if ruleset == p.loaded {
		return nil
	}
	if err := p.Load(ctx, ruleset); err != nil {
		return fmt.Errorf("the private addresses', Traffic rules' and public ports' tables: %w", err)
	}
	listed, err := p.List(ctx)
	if err != nil {
		return fmt.Errorf("the private addresses', Traffic rules' and public ports' tables are not live: %w", err)
	}
	p.loaded, p.listed = ruleset, listed
	return nil
}

// keep loads the tables again when the Server's subnet changes them, and when the live ones are gone or someone changed
// them, as `nft flush ruleset` does: without them an App's private address answers nothing and its Traffic rules hold
// nothing.
func (p *Private) keep(ctx context.Context) error {
	p.loading.Lock()
	defer p.loading.Unlock()
	if p.loaded != "" {
		if live, err := p.List(ctx); err != nil || live != p.listed {
			slog.Warn("the private addresses', Traffic rules' and public ports' tables are loaded again: they were "+
				"gone or changed", "error", err)
			p.loaded = ""
		}
	}
	return p.sync(ctx, p.document())
}

// localMembers are the admitted containers the document does not hold with the same identity. One the document holds
// as it was admitted is forgotten, so the map stays as small as the containers the document has not caught up with.
func (p *Private) localMembers(document v1.NetConfig) []v1.Member {
	p.mu.Lock()
	defer p.mu.Unlock()
	known := map[string]v1.Member{}
	for _, member := range document.Isolation.Members {
		known[member.Address] = member
	}
	out := []v1.Member{}
	for _, address := range memberAddresses(p.local) {
		member := p.local[address]
		if known[member.Address] == member {
			delete(p.local, address)
			continue
		}
		out = append(out, member)
	}
	return out
}

// LoadKept applies the document on disk, unless one was applied already. A missing one leaves none loaded, and so does
// a damaged one, with statefile.ErrDamaged.
func (p *Private) LoadKept(ctx context.Context) error {
	p.mu.Lock()
	loaded := p.applied != nil
	p.mu.Unlock()
	if loaded {
		return nil
	}
	kept, err := p.Kept()
	if err != nil || kept == nil {
		return err
	}
	if err := p.apply(ctx, *kept); err != nil {
		slog.Warn("the kept network document was not applied", "error", err)
	}
	return nil
}

// Kept is the document on disk, nil before the first one. One it cannot read is statefile.ErrDamaged.
func (p *Private) Kept() (*AppliedNet, error) {
	data, err := os.ReadFile(p.Path())
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var applied AppliedNet
	if err := v1.Decode(data, &applied); err != nil {
		return nil, statefile.Damaged(p.Path(), err)
	}
	if err := ValidateNet(applied.Document); err != nil {
		return nil, statefile.Damaged(p.Path(), err)
	}
	return &applied, nil
}

// Run applies the document on disk (LoadKept), then keeps its tables loaded (keep) until ctx ends, also those of a
// document that arrives later. The tables stay when it returns.
func (p *Private) Run(ctx context.Context, every time.Duration) error {
	if err := p.LoadKept(ctx); err != nil && !errors.Is(err, statefile.ErrDamaged) {
		return err
	}
	ticker := time.NewTicker(every)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return nil
		case <-ticker.C:
			if err := p.keep(ctx); err != nil && ctx.Err() == nil {
				slog.Warn("the private addresses' table", "error", err)
			}
		}
	}
}

// Lookup is the private address name resolves to in the Environment.
func (p *Private) Lookup(environment, name string) (netip.Addr, bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	address, ok := p.names[environment][name]
	return address, ok
}

// Named are the containers' addresses the applied document names, on every Server.
func (p *Private) Named() map[netip.Addr]bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	named := map[netip.Addr]bool{}
	if p.applied != nil {
		for _, member := range p.applied.Document.Isolation.Members {
			if address, err := netip.ParseAddr(member.Address); err == nil {
				named[address] = true
			}
		}
	}
	return named
}

// Registry is where the Compute's registry answers now, `address:port` on wg0, from the applied document; empty before
// the first, or while the Compute runs no registry. Images on runtime.ComputeRegistry are pulled from there.
func (p *Private) Registry() string {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.applied == nil || len(p.applied.Document.Isolation.Registry) == 0 {
		return ""
	}
	return p.applied.Document.Isolation.Registry[0]
}

// Revision is the applied document's revision, empty before the first.
func (p *Private) Revision() string {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.applied == nil {
		return ""
	}
	return p.applied.Revision
}
