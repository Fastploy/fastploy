package server

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"sync"
	"time"

	"github.com/fastploy/fastploy/proxy/internal/pages"
)

var (
	ErrorNoHealthyTargets            = errors.New("no healthy targets")
	ErrorTargetFailedToBecomeHealthy = errors.New("target failed to become healthy within configured timeout")
)

type TargetList []*Target

func NewTargetList(addresses []string, options TargetOptions) (TargetList, error) {
	targets := TargetList{}

	for _, address := range addresses {
		target, err := NewTarget(address, options)
		if err != nil {
			return nil, err
		}
		targets = append(targets, target)
	}

	return targets, nil
}

func (tl TargetList) Names() []string {
	names := []string{}
	for _, target := range tl {
		names = append(names, target.Address())
	}
	return names
}

func (tl TargetList) BeginHealthChecks() {
	for _, target := range tl {
		target.BeginHealthChecks()
	}
}

func (tl TargetList) StopHealthChecks() {
	for _, target := range tl {
		target.StopHealthChecks()
	}
}

// LoadBalancer sends each request to the next healthy target in turn: plain round-robin over every healthy
// target of the route, whether it runs on this Server or on another one over wg0. Health is read at each claim,
// so a target that a new document carries over keeps its state in whichever balancer serves it.
type LoadBalancer struct {
	all   TargetList
	index int
	lock  sync.Mutex
}

func NewLoadBalancer(targets TargetList) *LoadBalancer {
	lb := &LoadBalancer{all: targets}
	lb.all.BeginHealthChecks()
	return lb
}

// continueFrom takes the turn of the balancer a route had under the previous document: every change on a Compute
// sends a new document, and a balancer that started over at each one would send the next request to the same target.
func (lb *LoadBalancer) continueFrom(previous *LoadBalancer) {
	previous.lock.Lock()
	defer previous.lock.Unlock()
	lb.index = previous.index
}

func (lb *LoadBalancer) Targets() TargetList {
	return lb.all
}

// WaitUntilHealthy waits until every one of targets is healthy, or the timeout passes.
func (lb *LoadBalancer) WaitUntilHealthy(targets TargetList, timeout time.Duration) error {
	deadline := time.Now().Add(timeout)
	for {
		pending := 0
		for _, target := range targets {
			if target.State() != TargetStateHealthy {
				pending++
			}
		}
		if pending == 0 {
			return nil
		}
		if time.Now().After(deadline) {
			return fmt.Errorf("%w (%s, %d of %d)", ErrorTargetFailedToBecomeHealthy, timeout, pending, len(targets))
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func (lb *LoadBalancer) MarkAllHealthy() {
	for _, target := range lb.all {
		target.updateState(TargetStateHealthy)
	}
}

func (lb *LoadBalancer) Dispose() {
	lb.all.StopHealthChecks()
}

func (lb *LoadBalancer) DrainAll(timeout time.Duration) {
	var wg sync.WaitGroup
	for _, target := range lb.all {
		wg.Go(func() { target.Drain(timeout) })
	}
	wg.Wait()
}

// ServeHTTP sends the request to a target. A request with no body that a target refused before anything was
// sent, such as a GET to a Replica that just stopped, is tried once more on another target.
func (lb *LoadBalancer) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	var failed *Target
	for try := 0; try < 2; try++ {
		target, req, err := lb.claimTarget(r, failed)
		if errors.Is(err, ErrorDraining) && askReroute(r) {
			// The request found this balancer just before a new document replaced it: the router sends it
			// along the new one.
			return
		}
		if err != nil {
			pages.SetErrorResponse(w, r, http.StatusServiceUnavailable, nil)
			return
		}

		retryable := try == 0 && isRetryable(r)
		if !target.SendRequest(w, req, retryable) {
			return
		}
		failed = target
	}
}

type contextKeyReroute struct{}

// reroute lets a request found on a replaced balancer go through the router once more.
type reroute struct {
	asked bool
}

func withReroute(r *http.Request) (*http.Request, *reroute) {
	state := &reroute{}
	return r.WithContext(context.WithValue(r.Context(), contextKeyReroute{}, state)), state
}

func askReroute(r *http.Request) bool {
	state, ok := r.Context().Value(contextKeyReroute{}).(*reroute)
	if !ok || state.asked {
		return false
	}
	state.asked = true
	return true
}

func isRetryable(r *http.Request) bool {
	switch r.Method {
	case http.MethodGet, http.MethodHead, http.MethodOptions:
		return r.Body == nil || r.Body == http.NoBody || r.ContentLength == 0
	}
	return false
}

func (lb *LoadBalancer) claimTarget(req *http.Request, exclude *Target) (*Target, *http.Request, error) {
	lb.lock.Lock()
	defer lb.lock.Unlock()

	target := lb.nextTarget(exclude)
	if target == nil && len(lb.targetsIn(TargetStateDraining)) > 0 {
		// Every target left is leaving: a new document took them out.
		return nil, nil, ErrorDraining
	}
	if target == nil {
		return nil, nil, ErrorNoHealthyTargets
	}

	req, err := target.StartRequest(req)
	return target, req, err
}

func (lb *LoadBalancer) nextTarget(exclude *Target) *Target {
	candidates := lb.targetsIn(TargetStateHealthy)
	if len(candidates) == 0 {
		// With nothing healthy, a target that was healthy before is still the best try: a single Replica that
		// failed one check should not turn every request into a 503.
		candidates = lb.targetsIn(TargetStateUnhealthy)
	}

	for range candidates {
		lb.index = (lb.index + 1) % len(candidates)
		if target := candidates[lb.index]; target != exclude {
			return target
		}
	}
	return nil
}

func (lb *LoadBalancer) targetsIn(state TargetState) TargetList {
	result := TargetList{}
	for _, target := range lb.all {
		if target.State() == state {
			result = append(result, target)
		}
	}
	return result
}
