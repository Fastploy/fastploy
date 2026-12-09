package runtime

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"log/slog"
	"net"
	"net/netip"
	"time"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

// ProbePort is the UDP port each Agent probes its takeover set on, and answers on, at its wg0 address.
const ProbePort = 51821

// probeMessage is one datagram between Agents over wg0: a probe, or the answer to one with the same nonce and every
// workload moved away from the prober.
type probeMessage struct {
	Kind   string              `json:"kind"`
	Server string              `json:"server"`
	Nonce  string              `json:"nonce"`
	Moved  []v1.OwnershipEpoch `json:"moved"`
}

const (
	probeKind  = "probe"
	answerKind = "answer"
	// maxProbeBytes bounds a datagram: an answer lists at most the moved workloads of one Server.
	maxProbeBytes = 64 * 1024
)

// Prober probes each member of the takeover set every P/2 over wg0, from and to ProbePort at the members' wg0
// addresses, and answers their probes ("Contacts"). Only a datagram from a member's own address and port
// counts: wg0 lets a peer send only from the addresses WireGuard gives its key, and containers have addresses of
// their own.
type Prober struct {
	Lease *Lease
	// Port is each member's probe port; ProbePort when nil. Tests give each its own port on the loopback.
	Port func(server string) uint16
	// Every is the probe round, P/2 when zero.
	Every time.Duration
	// Listen opens the socket at this Server's address; net.ListenUDP when nil.
	Listen func(address netip.AddrPort) (*net.UDPConn, error)

	pending map[string]pendingProbe
}

type pendingProbe struct {
	server  string
	started time.Duration
}

type received struct {
	message probeMessage
	from    netip.AddrPort
}

// Run probes and answers until ctx ends, opening the socket once the network document names this Server's address,
// and again when it changes.
func (p *Prober) Run(ctx context.Context) {
	every := durationOr(p.Every, probeRoundEvery)
	tick := time.NewTicker(every)
	defer tick.Stop()
	var conn *net.UDPConn
	var bound netip.AddrPort
	inbox := make(chan received, 64)
	defer func() {
		if conn != nil {
			_ = conn.Close()
		}
	}()
	for due := true; ; {
		if address, ok := p.address(p.Lease.Self); ok && address != bound {
			if conn != nil {
				_ = conn.Close()
				conn = nil
			}
			if opened, err := p.listen(address); err != nil {
				slog.Warn("the lease's probes cannot listen on wg0 yet", "address", address, "error", err)
			} else {
				conn, bound = opened, address
				go readProbes(ctx, conn, inbox)
			}
		}
		if conn != nil && due {
			p.probe(conn, every)
		}
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
			due = true
		case message := <-inbox:
			due = false
			p.handle(conn, message)
		}
	}
}

func (p *Prober) listen(address netip.AddrPort) (*net.UDPConn, error) {
	if p.Listen != nil {
		return p.Listen(address)
	}
	return net.ListenUDP("udp", net.UDPAddrFromAddrPort(address))
}

// address is a Server's probe address: its wg0 address in the network document, at its port.
func (p *Prober) address(server string) (netip.AddrPort, bool) {
	if p.Lease.Net == nil {
		return netip.AddrPort{}, false
	}
	servers, _, _ := p.Lease.Net()
	for _, member := range servers {
		if member.Server != server {
			continue
		}
		address, err := netip.ParseAddr(member.Address)
		if err != nil {
			return netip.AddrPort{}, false
		}
		port := uint16(ProbePort)
		if p.Port != nil {
			port = p.Port(server)
		}
		return netip.AddrPortFrom(address, port), true
	}
	return netip.AddrPort{}, false
}

// probe sends each member a probe with a fresh nonce, forgetting probes older than P that were never answered.
func (p *Prober) probe(conn *net.UDPConn, every time.Duration) {
	now := p.Lease.Clock()
	if p.pending == nil {
		p.pending = map[string]pendingProbe{}
	}
	for nonce, probe := range p.pending {
		if now-probe.started > every {
			delete(p.pending, nonce)
		}
	}
	members, _ := p.Lease.members()
	for _, member := range members {
		address, ok := p.address(member.Server)
		if !ok {
			continue
		}
		nonce := newNonce()
		p.pending[nonce] = pendingProbe{server: member.Server, started: now}
		sendProbe(conn, address, probeMessage{Kind: probeKind, Server: p.Lease.Self, Nonce: nonce, Moved: []v1.OwnershipEpoch{}})
	}
}

// handle answers a member's probe, and takes a member's answer to a probe still pending.
func (p *Prober) handle(conn *net.UDPConn, in received) {
	address, known := p.address(in.message.Server)
	if !known || address != in.from || !p.isMember(in.message.Server) {
		return
	}
	switch in.message.Kind {
	case probeKind:
		p.Lease.Contacted(in.message.Server)
		if conn != nil {
			sendProbe(conn, in.from, probeMessage{Kind: answerKind, Server: p.Lease.Self, Nonce: in.message.Nonce,
				Moved: p.Lease.Moved(in.message.Server)})
		}
	case answerKind:
		probe, ok := p.pending[in.message.Nonce]
		if !ok || probe.server != in.message.Server {
			return
		}
		delete(p.pending, in.message.Nonce)
		p.Lease.Answered(in.message.Server, probe.started, in.message.Moved)
	}
}

func (p *Prober) isMember(server string) bool {
	members, _ := p.Lease.members()
	for _, member := range members {
		if member.Server == server {
			return true
		}
	}
	return false
}

func readProbes(ctx context.Context, conn *net.UDPConn, inbox chan<- received) {
	buffer := make([]byte, maxProbeBytes)
	for {
		count, from, err := conn.ReadFromUDPAddrPort(buffer)
		if err != nil {
			return
		}
		var message probeMessage
		if json.Unmarshal(buffer[:count], &message) != nil {
			continue
		}
		select {
		case inbox <- received{message: message, from: netip.AddrPortFrom(from.Addr().Unmap(), from.Port())}:
		case <-ctx.Done():
			return
		}
	}
}

func sendProbe(conn *net.UDPConn, to netip.AddrPort, message probeMessage) {
	data, err := json.Marshal(message)
	if err != nil {
		return
	}
	// A datagram lost is a probe unanswered; the next round tries again.
	_, _ = conn.WriteToUDPAddrPort(data, to)
}

func newNonce() string {
	nonce := make([]byte, 16)
	_, _ = rand.Read(nonce)
	return base64.RawURLEncoding.EncodeToString(nonce)
}
