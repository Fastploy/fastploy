package runtime

import (
	"context"
	"encoding/json"
	"net"
	"net/netip"
	"sync"
	"testing"
	"time"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

// probeAgent is one Agent's lease and prober on the loopback, each Server on a port of its own, its boot clock the
// real one plus an offset a test moves forward.
type probeAgent struct {
	lease  *Lease
	cancel context.CancelFunc
	mu     sync.Mutex
	skip   time.Duration
}

func (a *probeAgent) jump(by time.Duration) {
	a.mu.Lock()
	a.skip += by
	a.mu.Unlock()
}

type probeNet struct {
	mu    sync.Mutex
	ports map[string]uint16
	moved []v1.MovedWorkload
}

func (n *probeNet) document() ([]v1.LeaseMember, []v1.MovedWorkload, bool) {
	n.mu.Lock()
	defer n.mu.Unlock()
	servers := []v1.LeaseMember{}
	for _, server := range []string{"a", "b"} {
		servers = append(servers, v1.LeaseMember{Server: server, Address: "127.0.0.1"})
	}
	return servers, append([]v1.MovedWorkload{}, n.moved...), true
}

func (n *probeNet) port(server string) uint16 {
	n.mu.Lock()
	defer n.mu.Unlock()
	return n.ports[server]
}

func freePort(t *testing.T) uint16 {
	t.Helper()
	conn, err := net.ListenUDP("udp", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	return uint16(conn.LocalAddr().(*net.UDPAddr).Port)
}

func startProbeAgent(t *testing.T, self string, network *probeNet) *probeAgent {
	t.Helper()
	agent := &probeAgent{}
	start := time.Now()
	revision := "r1"
	agent.lease = &Lease{Self: self, Boot: "boot", Directory: t.TempDir(), Net: network.document,
		Clock: func() time.Duration {
			agent.mu.Lock()
			defer agent.mu.Unlock()
			return time.Hour + time.Since(start) + agent.skip
		},
		Owned: func() (*string, []v1.OwnershipEpoch) {
			return &revision, []v1.OwnershipEpoch{{Workload: job, Epoch: 1}}
		}}
	if err := agent.lease.Load(); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	agent.cancel = cancel
	done := make(chan struct{})
	go func() {
		defer close(done)
		(&Prober{Lease: agent.lease, Port: network.port, Every: 20 * time.Millisecond}).Run(ctx)
	}()
	t.Cleanup(func() {
		cancel()
		<-done
	})
	return agent
}

func TestPeersVouchOverTheMeshAndASilentMeshFences(t *testing.T) {
	network := &probeNet{ports: map[string]uint16{"a": freePort(t), "b": freePort(t)}}
	a, b := startProbeAgent(t, "a", network), startProbeAgent(t, "b", network)
	eventually(t, "a and b hear each other, and b answered a", func() bool {
		a.lease.mu.Lock()
		answered := a.lease.times.Answered > 0
		a.lease.mu.Unlock()
		return answered && contactOf(a.lease, "b") != nil && contactOf(b.lease, "a") != nil
	})
	// The lease runs out in 300 ms, counted from when b already answers: a busy runner can take longer than that for
	// the first answer, and without one a rightly fences. The renewal also lifts the fence a took before any lease.
	// The control plane stays away.
	deadline := a.lease.Clock() + 300*time.Millisecond
	a.lease.Renewed(deadline-LeaseDuration, v1.LeaseAnswer{Revision: new("r1"), Epochs: []v1.OwnershipEpoch{}})
	// b answers within P, so a's job runs on past the deadline.
	eventually(t, "past the deadline", func() bool { return a.lease.Clock() > deadline })
	if !a.lease.Allowed(job) {
		t.Fatalf("fenced with b answering: %v", a.lease.Fenced())
	}

	// b goes silent: once P passes without an answer, a fences.
	b.cancel()
	a.jump(ProbeEvery + time.Second)
	if a.lease.Allowed(job) {
		t.Fatal("a ran on with its lease expired and no member answering")
	}
}

func TestAMovedAnswerFencesWithinTheLease(t *testing.T) {
	network := &probeNet{ports: map[string]uint16{"a": freePort(t), "b": freePort(t)}}
	a, _ := startProbeAgent(t, "a", network), startProbeAgent(t, "b", network)
	a.lease.Renewed(a.lease.Clock(), v1.LeaseAnswer{Revision: new("r1"), Epochs: []v1.OwnershipEpoch{}})
	if !a.lease.Allowed(job) {
		t.Fatal("not allowed within the lease")
	}
	network.mu.Lock()
	network.moved = []v1.MovedWorkload{{Workload: job, From: "a", Epoch: 2}}
	network.mu.Unlock()
	eventually(t, "a fenced by b's answer", func() bool { return a.lease.Fenced()[job] != "" })
}

func TestAProbeFromAnotherAddressOrPortIsNotAContact(t *testing.T) {
	network := &probeNet{ports: map[string]uint16{"a": freePort(t), "b": freePort(t)}}
	a := startProbeAgent(t, "a", network)
	forger, err := net.ListenUDP("udp", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	defer forger.Close()
	data, _ := json.Marshal(probeMessage{Kind: probeKind, Server: "b", Nonce: "n", Moved: []v1.OwnershipEpoch{}})
	to := netip.AddrPortFrom(netip.MustParseAddr("127.0.0.1"), network.port("a"))
	// a's socket opens once it reads its own address: keep sending until the round has surely run, then check.
	answered := make(chan bool, 1)
	go func() {
		buffer := make([]byte, 1024)
		_ = forger.SetReadDeadline(time.Now().Add(500 * time.Millisecond))
		_, _, err := forger.ReadFromUDPAddrPort(buffer)
		answered <- err == nil
	}()
	for range 20 {
		_, _ = forger.WriteToUDPAddrPort(data, to)
	}
	if <-answered {
		t.Fatal("a answered a probe from another port")
	}
	if contactOf(a.lease, "b") != nil {
		t.Fatal("a forged probe counted as b's contact")
	}
}

func contactOf(lease *Lease, server string) *int64 {
	for _, contact := range lease.Report().Contacts {
		if contact.Server == server {
			return contact.AgeMs
		}
	}
	return nil
}
