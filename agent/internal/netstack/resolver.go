package netstack

import (
	"context"
	"errors"
	"log/slog"
	"net"
	"net/netip"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/miekg/dns"
)

const (
	// privateTTL is how long a container keeps a private name's answer: a Stack alias may move to another App.
	privateTTL = 5
	// maxCachedTTL and maxNegativeTTL bound how long a forwarded answer, and a forwarded name that does not exist, are
	// kept.
	maxCachedTTL   = 300
	maxNegativeTTL = 30
	// cacheEntries bounds the forwarded answers kept.
	cacheEntries = 4096
	// upstreamTimeout is how long one of the host's resolvers has to answer before the next is asked.
	upstreamTimeout = 2 * time.Second
)

// Resolver is the containers' DNS on the Server's gateway, port 53, which each container's resolv.conf names. A
// single-label name is a private name: it resolves only to the private address of that name in the asking container's
// Environment, so a preview never sees production's, and does not exist otherwise. Every other name is forwarded to the
// host's resolvers, and the answers are cached. It answers from the network document the Agent kept, so it works with
// the control plane away. Only the Server's own containers are answered.
type Resolver struct {
	// Lookup is the private address of a name in an Environment.
	Lookup func(environment, name string) (netip.Addr, bool)
	// Environment is the Environment of the container holding an address on this Server.
	Environment func(address netip.Addr) (string, bool)
	// Subnet is the Server's container subnet; the resolver listens on its gateway.
	Subnet func() (netip.Prefix, error)
	// Upstreams are the host's resolvers, as host:port.
	Upstreams func() []string
	// Wait is how long a query from a container the runtime has not recorded yet waits for it: a container may ask
	// before its start is recorded.
	Wait time.Duration
	// Now is the clock of the cache; time.Now when nil.
	Now func() time.Time

	once  sync.Once
	mu    sync.Mutex
	cache map[cacheKey]cached
}

type cacheKey struct {
	name             string
	qtype, qclass    uint16
	dnssec, noVerify bool
}

type cached struct {
	answer  *dns.Msg
	stored  time.Time
	expires time.Time
}

// SystemUpstreams are the resolvers of the host's /etc/resolv.conf (systemd-resolved's stub on most Servers), never
// a container's address.
func SystemUpstreams() []string {
	config, err := dns.ClientConfigFromFile("/etc/resolv.conf")
	if err != nil {
		return nil
	}
	var out []string
	for _, server := range config.Servers {
		if address, err := netip.ParseAddr(server); err == nil && !containerRange.Contains(address.Unmap()) {
			out = append(out, net.JoinHostPort(server, config.Port))
		}
	}
	return out
}

func (r *Resolver) now() time.Time {
	if r.Now != nil {
		return r.Now()
	}
	return time.Now()
}

// ServeDNS answers one query.
func (r *Resolver) ServeDNS(w dns.ResponseWriter, request *dns.Msg) {
	answer := r.Answer(context.Background(), sourceOf(w.RemoteAddr()), request)
	if size := udpSize(w, request); size > 0 {
		answer.Truncate(size)
	}
	_ = w.WriteMsg(answer)
}

// Answer is the answer to a query from source.
func (r *Resolver) Answer(ctx context.Context, source netip.Addr, request *dns.Msg) *dns.Msg {
	subnet, err := r.Subnet()
	if err != nil || !subnet.IsValid() || !subnet.Contains(source) {
		return failure(request, dns.RcodeRefused)
	}
	if len(request.Question) != 1 || request.Opcode != dns.OpcodeQuery {
		return failure(request, dns.RcodeFormatError)
	}
	question := request.Question[0]
	name := strings.ToLower(dns.Fqdn(question.Name))
	if dns.CountLabel(name) == 1 {
		return r.private(ctx, source, request, name)
	}
	return r.forward(ctx, request, name)
}

// private answers a single-label name from the asking container's Environment.
func (r *Resolver) private(ctx context.Context, source netip.Addr, request *dns.Msg, name string) *dns.Msg {
	answer := new(dns.Msg)
	answer.SetReply(request)
	answer.Authoritative, answer.RecursionAvailable = true, true
	environment, known := r.environment(ctx, source)
	var address netip.Addr
	if known {
		address, known = r.Lookup(environment, strings.TrimSuffix(name, "."))
	}
	if !known {
		answer.Rcode = dns.RcodeNameError
		return answer
	}
	question := request.Question[0]
	if question.Qclass == dns.ClassINET && (question.Qtype == dns.TypeA || question.Qtype == dns.TypeANY) {
		answer.Answer = []dns.RR{&dns.A{Hdr: dns.RR_Header{Name: question.Name, Rrtype: dns.TypeA,
			Class: dns.ClassINET, Ttl: privateTTL}, A: address.AsSlice()}}
	}
	return answer
}

// environment is the Environment of the container at source, waiting up to r.Wait for the runtime to record it.
func (r *Resolver) environment(ctx context.Context, source netip.Addr) (string, bool) {
	deadline := time.Now().Add(r.Wait)
	for {
		if environment, ok := r.Environment(source); ok {
			return environment, true
		}
		if time.Now().After(deadline) {
			return "", false
		}
		select {
		case <-ctx.Done():
			return "", false
		case <-time.After(50 * time.Millisecond):
		}
	}
}

// forward answers from the cache, or from the first of the host's resolvers that answers.
func (r *Resolver) forward(ctx context.Context, request *dns.Msg, name string) *dns.Msg {
	question := request.Question[0]
	key := cacheKey{name: name, qtype: question.Qtype, qclass: question.Qclass, noVerify: request.CheckingDisabled}
	if opt := request.IsEdns0(); opt != nil {
		key.dnssec = opt.Do()
	}
	if hit := r.cached(key); hit != nil {
		return reply(request, hit)
	}
	query := new(dns.Msg)
	query.SetQuestion(question.Name, question.Qtype)
	query.Question[0].Qclass = question.Qclass
	query.RecursionDesired, query.CheckingDisabled = true, request.CheckingDisabled
	query.SetEdns0(dns.DefaultMsgSize, key.dnssec)
	for _, upstream := range r.Upstreams() {
		answer, err := exchange(ctx, query, upstream)
		if err != nil {
			slog.Debug("a resolver did not answer", "resolver", upstream, "error", err)
			continue
		}
		r.store(key, answer)
		return reply(request, answer)
	}
	return failure(request, dns.RcodeServerFailure)
}

// exchange asks upstream over UDP, and again over TCP for an answer that did not fit.
func exchange(ctx context.Context, query *dns.Msg, upstream string) (*dns.Msg, error) {
	client := &dns.Client{Net: "udp", Timeout: upstreamTimeout}
	answer, _, err := client.ExchangeContext(ctx, query, upstream)
	if err == nil && answer.Truncated {
		client.Net = "tcp"
		answer, _, err = client.ExchangeContext(ctx, query, upstream)
	}
	if err == nil && answer.Rcode != dns.RcodeSuccess && answer.Rcode != dns.RcodeNameError {
		err = errors.New(dns.RcodeToString[answer.Rcode])
	}
	return answer, err
}

// reply is answer to request: request's ID and question, answer's records and code.
func reply(request, answer *dns.Msg) *dns.Msg {
	out := new(dns.Msg)
	out.SetReply(request)
	out.Rcode, out.RecursionAvailable = answer.Rcode, true
	out.AuthenticatedData = answer.AuthenticatedData
	out.Answer, out.Ns = answer.Answer, answer.Ns
	for _, record := range answer.Extra {
		if record.Header().Rrtype != dns.TypeOPT {
			out.Extra = append(out.Extra, record)
		}
	}
	if opt := request.IsEdns0(); opt != nil {
		out.SetEdns0(dns.DefaultMsgSize, opt.Do())
	}
	return out
}

func failure(request *dns.Msg, code int) *dns.Msg {
	answer := new(dns.Msg)
	answer.SetRcode(request, code)
	answer.RecursionAvailable = true
	return answer
}

// ttlOf is how long an answer may be kept: its records' lowest TTL, or, for a name or type that does not exist, its
// SOA's negative TTL, each within its bound.
func ttlOf(answer *dns.Msg) uint32 {
	records, bound := answer.Answer, uint32(maxCachedTTL)
	if len(records) == 0 {
		records, bound = answer.Ns, maxNegativeTTL
	}
	ttl := bound
	found := false
	for _, record := range records {
		value := record.Header().Ttl
		if soa, ok := record.(*dns.SOA); ok && len(answer.Answer) == 0 {
			value = min(value, soa.Minttl)
		}
		ttl, found = min(ttl, value), true
	}
	if !found {
		return 0
	}
	return ttl
}

func (r *Resolver) store(key cacheKey, answer *dns.Msg) {
	ttl := ttlOf(answer)
	if ttl == 0 {
		return
	}
	r.once.Do(func() { r.cache = map[cacheKey]cached{} })
	now := r.now()
	r.mu.Lock()
	defer r.mu.Unlock()
	if len(r.cache) >= cacheEntries {
		for other, entry := range r.cache {
			if !now.Before(entry.expires) {
				delete(r.cache, other)
			}
		}
		for other := range r.cache {
			if len(r.cache) < cacheEntries {
				break
			}
			delete(r.cache, other)
		}
	}
	r.cache[key] = cached{answer: answer.Copy(), stored: now, expires: now.Add(time.Duration(ttl) * time.Second)}
}

// cached is a copy of the kept answer with its TTLs counted down, or nil.
func (r *Resolver) cached(key cacheKey) *dns.Msg {
	r.once.Do(func() { r.cache = map[cacheKey]cached{} })
	now := r.now()
	r.mu.Lock()
	entry, ok := r.cache[key]
	if ok && !now.Before(entry.expires) {
		delete(r.cache, key)
		ok = false
	}
	r.mu.Unlock()
	if !ok {
		return nil
	}
	answer := entry.answer.Copy()
	elapsed := uint32(now.Sub(entry.stored) / time.Second)
	for _, section := range [][]dns.RR{answer.Answer, answer.Ns, answer.Extra} {
		for _, record := range section {
			if header := record.Header(); header.Rrtype != dns.TypeOPT {
				header.Ttl -= min(elapsed, header.Ttl)
			}
		}
	}
	return answer
}

func sourceOf(address net.Addr) netip.Addr {
	var ip net.IP
	switch a := address.(type) {
	case *net.UDPAddr:
		ip = a.IP
	case *net.TCPAddr:
		ip = a.IP
	}
	out, _ := netip.AddrFromSlice(ip)
	return out.Unmap()
}

// udpSize is the largest answer a UDP query takes, 0 over TCP.
func udpSize(w dns.ResponseWriter, request *dns.Msg) int {
	if _, ok := w.RemoteAddr().(*net.UDPAddr); !ok {
		return 0
	}
	if opt := request.IsEdns0(); opt != nil {
		return int(max(opt.UDPSize(), dns.MinMsgSize))
	}
	return dns.MinMsgSize
}

// Run serves on the gateway of the Server's container subnet, port 53, over UDP and TCP, from the moment the Server
// has a subnet, moving when it changes, until ctx ends. The sockets bind before fp0 holds the address (IP_FREEBIND).
func (r *Resolver) Run(ctx context.Context, every time.Duration) {
	var serving netip.Addr
	var servers []*dns.Server
	stop := func() {
		for _, server := range servers {
			_ = server.Shutdown()
		}
		servers, serving = nil, netip.Addr{}
	}
	defer stop()
	ticker := time.NewTicker(every)
	defer ticker.Stop()
	for {
		subnet, err := r.Subnet()
		if want := Gateway(subnet); err == nil && subnet.IsValid() && want != serving {
			stop()
			if servers, err = r.listen(ctx, want); err != nil {
				slog.Warn("the resolver could not listen", "address", want, "error", err)
			} else {
				serving = want
				slog.Info("the resolver answers containers", "address", want)
			}
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

func (r *Resolver) listen(ctx context.Context, address netip.Addr) ([]*dns.Server, error) {
	at := net.JoinHostPort(address.String(), strconv.Itoa(53))
	config := freebind()
	packets, err := config.ListenPacket(ctx, "udp4", at)
	if err != nil {
		return nil, err
	}
	stream, err := config.Listen(ctx, "tcp4", at)
	if err != nil {
		_ = packets.Close()
		return nil, err
	}
	servers := []*dns.Server{{PacketConn: packets, Handler: r}, {Listener: stream, Handler: r}}
	for _, server := range servers {
		go func() {
			if err := server.ActivateAndServe(); err != nil {
				slog.Warn("the resolver stopped", "address", at, "error", err)
			}
		}()
	}
	return servers, nil
}
