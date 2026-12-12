package mesh

import (
	"context"
	"log/slog"
	"maps"
	"slices"
	"sync"
	"time"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	"github.com/fastploy/fastploy/agent/internal/work"
)

const (
	// reportEvery is how often the Agent sends the mesh report unasked.
	reportEvery = time.Minute
	// expectFor is how long an announced nonce is awaited: the control plane sends the datagram right after the Agent
	// took the announcement, and judges the round a minute later.
	expectFor = 2 * time.Minute
	// maxExpected bounds the nonces awaited at once.
	maxExpected = 64
	// probeDelay gathers the outside probe's datagrams of one round (UDP, then TCP 80 and 443) into one report.
	probeDelay = time.Second
	// maxProbes is how many nonces one report carries (report.mesh.json allows 64); older ones are dropped first.
	maxProbes = 64
)

// Service is the mesh inside `fastploy-agent run`: it applies mesh.config work, and sends the mesh report every
// minute, after each document, and a second after the outside probe's datagram arrives.
type Service struct {
	Mesh *Mesh
	// Send posts a report (POST /v1/reports/mesh, signed).
	Send func(ctx context.Context, report []byte) error
	// Every is how often the report is sent unasked; reportEvery when zero.
	Every  time.Duration
	probes chan v1.ProbeReceipt
	kick   chan struct{}
	// expected are the nonces the control plane announced (mesh.probe), until when each is awaited. Only these are
	// reported, so a flood of datagrams that merely start with FPPROBE1 cannot crowd the real one out.
	lock     sync.Mutex
	expected map[string]time.Time
}

// NewService is a Service with its channels.
func NewService(mesh *Mesh, send func(context.Context, []byte) error) *Service {
	return &Service{Mesh: mesh, Send: send, probes: make(chan v1.ProbeReceipt, maxProbes), kick: make(chan struct{}, 1),
		expected: map[string]time.Time{}}
}

// Expect is the mesh.probe executor: the control plane announces the nonces it is about to send.
func (s *Service) Expect(_ context.Context, _ v1.Work, payload any) work.Outcome {
	now := time.Now()
	s.lock.Lock()
	defer s.lock.Unlock()
	maps.DeleteFunc(s.expected, func(_ string, until time.Time) bool { return now.After(until) })
	for _, nonce := range payload.(*v1.MeshProbe).Nonces {
		if len(s.expected) < maxExpected {
			s.expected[nonce] = now.Add(expectFor)
		}
	}
	return work.Outcome{State: v1.ResultSucceeded}
}

// Probe takes a nonce the NFLOG reader read: one the control plane announced, still awaited, goes in the next report,
// once; any other is dropped.
func (s *Service) Probe(receipt v1.ProbeReceipt) {
	s.lock.Lock()
	until, ok := s.expected[receipt.Nonce]
	if ok {
		delete(s.expected, receipt.Nonce)
	}
	s.lock.Unlock()
	if !ok || time.Now().After(until) {
		return
	}
	select {
	case s.probes <- receipt:
	default:
	}
}

// Execute applies a mesh.config document. A trial that failed and was reverted is not a failure: the result says what
// was reverted, and the control plane marks that path failed for an hour.
func (s *Service) Execute(ctx context.Context, item v1.Work, payload any) work.Outcome {
	reverted, err := s.Mesh.Apply(ctx, *item.Revision, *payload.(*v1.MeshConfig))
	if err != nil {
		return work.Failed(err)
	}
	select {
	case s.kick <- struct{}{}:
	default:
	}
	return work.Outcome{State: v1.ResultSucceeded, Data: v1.MeshConfigResult{Reverted: reverted}}
}

// Run sends reports once the first session opened, until ctx ends. Nonces whose report did not arrive go with the
// next one.
func (s *Service) Run(ctx context.Context, welcomed <-chan struct{}) {
	select {
	case <-ctx.Done():
		return
	case <-welcomed:
	}
	if err := s.Mesh.SyncNetwork(ctx); err != nil {
		slog.Warn("the firewall's container network and forwarding were not set from the mesh document", "error", err)
	}
	every := s.Every
	if every == 0 {
		every = reportEvery
	}
	ticker := time.NewTicker(every)
	defer ticker.Stop()
	pending := []v1.ProbeReceipt{}
	var gathered <-chan time.Time
	pending = s.send(ctx, pending)
	for {
		select {
		case <-ctx.Done():
			return
		case probe := <-s.probes:
			pending = withProbe(pending, probe)
			if gathered == nil {
				gathered = time.After(probeDelay)
			}
			continue
		case <-gathered:
			gathered = nil
		case <-s.kick:
		case <-ticker.C:
		}
		pending = s.send(ctx, pending)
	}
}

// send sends one report with the pending nonces, and answers those still pending.
func (s *Service) send(ctx context.Context, pending []v1.ProbeReceipt) []v1.ProbeReceipt {
	report, err := s.Mesh.Report(ctx, pending)
	if err == nil {
		var encoded []byte
		if encoded, err = v1.Encode(report); err == nil {
			err = s.Send(ctx, encoded)
		}
	}
	if err != nil {
		if ctx.Err() == nil {
			slog.Warn("mesh report not sent", "error", err)
		}
		return pending
	}
	return []v1.ProbeReceipt{}
}

func withProbe(pending []v1.ProbeReceipt, probe v1.ProbeReceipt) []v1.ProbeReceipt {
	if slices.ContainsFunc(pending, func(known v1.ProbeReceipt) bool { return known.Nonce == probe.Nonce }) {
		return pending
	}
	pending = append(pending, probe)
	if len(pending) > maxProbes {
		pending = pending[len(pending)-maxProbes:]
	}
	return pending
}
