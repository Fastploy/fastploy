package server

import (
	"crypto/tls"
	"log/slog"
	"net/http"
	"sync"
	"time"

	"github.com/fastploy/fastploy/proxy/internal/certs"
	"github.com/fastploy/fastploy/proxy/internal/config"
	"github.com/fastploy/fastploy/proxy/internal/metrics"
	"github.com/fastploy/fastploy/proxy/internal/middleware"
	"github.com/fastploy/fastploy/proxy/internal/pages"
)

// Router serves HTTP requests from the routes of the applied document.
type Router struct {
	metrics   *metrics.Metrics
	httpsPort int

	lock     sync.RWMutex
	services *ServiceMap
	certs    *certs.Store
	blocking *middleware.Blocking

	draining sync.WaitGroup
}

func NewRouter(tracker *metrics.Metrics, httpsPort int) *Router {
	empty, _ := certs.Load(&config.Document{}, true)
	return &Router{
		metrics:   tracker,
		httpsPort: httpsPort,
		services:  NewServiceMap(),
		certs:     empty,
	}
}

// Plan is a document's routes, built beside the live ones: new targets are being health-checked, and nothing
// serves from the plan until Commit swaps it in whole.
type Plan struct {
	services     *ServiceMap
	certs        *certs.Store
	blocking     *middleware.Blocking
	created      TargetList
	added        TargetList
	removed      TargetList
	drainTimeout time.Duration
}

// Prepare builds the plan of a document. A target whose address and options a route keeps carries over with its
// state and open requests; a new one starts its health checks. With restore, as at boot from saved state, every
// target counts as healthy at once, as the previous process left them.
func (r *Router) Prepare(doc *config.Document, store *certs.Store, restore bool) *Plan {
	r.lock.RLock()
	current := r.services
	r.lock.RUnlock()

	plan := &Plan{
		services:     NewServiceMap(),
		certs:        store,
		blocking:     middleware.NewBlocking(doc.Blocking),
		drainTimeout: doc.DrainTimeout.Or(config.DefaultDrainTimeout),
	}
	kept := map[*Target]bool{}

	for _, route := range doc.Routes {
		options := targetOptionsFor(route, doc.SourceAddress)
		previous := current.Get(route.ID)
		targets := r.targetsFor(route, options, previous, plan, kept)

		lb := NewLoadBalancer(targets)
		if restore {
			lb.MarkAllHealthy()
		}
		if previous != nil {
			lb.continueFrom(previous.lb)
		}

		traffic := middleware.NewTraffic(route.Traffic, route.ThroughCloudflare)
		if previous != nil && previous.traffic.Same(route.Traffic, route.ThroughCloudflare) {
			traffic = previous.traffic
		}
		plan.services.Set(newService(route, options, lb, traffic, r.metrics, r.httpsPort))
	}

	for _, service := range current.All() {
		for _, target := range service.lb.Targets() {
			if !kept[target] {
				plan.removed = append(plan.removed, target)
			}
		}
	}
	return plan
}

func (r *Router) targetsFor(route config.Route, options TargetOptions, previous *Service, plan *Plan, kept map[*Target]bool) TargetList {
	existing := map[string]*Target{}
	if previous != nil {
		for _, target := range previous.lb.Targets() {
			existing[target.Address()] = target
		}
	}

	targets := TargetList{}
	for _, entry := range route.Targets {
		old := existing[entry.Address]
		if old != nil && previous.targetOptions == options {
			kept[old] = true
			targets = append(targets, old)
			continue
		}

		// The document was validated, so every address parses.
		target, _ := NewTarget(entry.Address, options)
		plan.created = append(plan.created, target)
		if old != nil && old.State() == TargetStateHealthy {
			// The same Replica with new options: it was healthy a moment ago.
			target.updateState(TargetStateHealthy)
		} else {
			plan.added = append(plan.added, target)
		}
		targets = append(targets, target)
	}
	return targets
}

// WaitUntilHealthy waits for the plan's new targets to pass their health checks, so a switch never sends
// requests to a Replica that cannot answer them yet. A target that is still not healthy at the timeout joins
// once it is.
func (p *Plan) WaitUntilHealthy(timeout time.Duration) error {
	if len(p.added) == 0 {
		return nil
	}
	return (&LoadBalancer{}).WaitUntilHealthy(p.added, timeout)
}

// Abort stops what Prepare started, for a plan that will not be committed.
func (p *Plan) Abort() {
	p.created.StopHealthChecks()
}

// Commit swaps the plan in at once, then drains the targets it no longer uses, in the background, for the drain
// window.
func (r *Router) Commit(plan *Plan) {
	r.lock.Lock()
	r.services = plan.services
	r.certs = plan.certs
	r.blocking = plan.blocking
	r.lock.Unlock()

	for _, target := range plan.removed {
		r.draining.Go(func() {
			target.Drain(plan.drainTimeout)
			target.StopHealthChecks()
		})
	}
}

// Drain waits for every open request, WebSockets included, until the timeout, as a process being replaced or
// stopped does.
func (r *Router) Drain(timeout time.Duration) {
	r.lock.RLock()
	services := r.services.All()
	r.lock.RUnlock()

	var wg sync.WaitGroup
	for _, service := range services {
		wg.Go(func() { service.lb.DrainAll(timeout) })
	}
	wg.Wait()

	finished := make(chan struct{})
	go func() {
		r.draining.Wait()
		close(finished)
	}()
	select {
	case <-finished:
	case <-time.After(timeout):
	}
}

// Dispose stops every health check, once the process has drained.
func (r *Router) Dispose() {
	r.lock.RLock()
	services := r.services.All()
	r.lock.RUnlock()

	for _, service := range services {
		service.lb.Dispose()
	}
}

func (r *Router) ServeHTTP(w http.ResponseWriter, req *http.Request) {
	req, state := withReroute(req)
	r.serve(w, req)
	if state.asked {
		r.serve(w, req)
	}
}

func (r *Router) serve(w http.ResponseWriter, req *http.Request) {
	r.lock.RLock()
	services, blocking := r.services, r.blocking
	r.lock.RUnlock()

	// Port 80 only redirects, so blocking runs on HTTPS alone, before any route.
	if req.TLS != nil && blocking.Blocks(req) {
		r.metrics.TrackBlocked()
		pages.SetErrorResponse(w, req, http.StatusForbidden, nil)
		return
	}

	service, _ := services.ServiceForRequest(req)
	if service == nil {
		pages.SetErrorResponse(w, req, http.StatusNotFound, nil)
		return
	}

	service.ServeHTTP(w, req)
}

func (r *Router) GetCertificate(hello *tls.ClientHelloInfo) (*tls.Certificate, error) {
	certificate, err := r.Certificates().Get(hello.ServerName)
	if err != nil {
		slog.Debug("No certificate for the handshake", "server_name", hello.ServerName, "error", err)
	}
	return certificate, err
}

// Certificates is the applied document's certificate store.
func (r *Router) Certificates() *certs.Store {
	r.lock.RLock()
	defer r.lock.RUnlock()

	return r.certs
}

// RouteStatus is one route as the Agent sees it: whether its hostname has a certificate yet, and its targets.
type RouteStatus struct {
	ID         string         `json:"id"`
	AppID      string         `json:"appId"`
	Host       string         `json:"host"`
	PathPrefix string         `json:"pathPrefix"`
	Secured    bool           `json:"secured"`
	Targets    []TargetStatus `json:"targets"`
}

type TargetStatus struct {
	Address string `json:"address"`
	State   string `json:"state"`
}

func (r *Router) Status() []RouteStatus {
	r.lock.RLock()
	services, store := r.services.All(), r.certs
	r.lock.RUnlock()

	result := make([]RouteStatus, 0, len(services))
	for _, service := range services {
		status := RouteStatus{
			ID:         service.route.ID,
			AppID:      service.route.AppID,
			Host:       service.route.Host,
			PathPrefix: service.route.PathPrefix,
			Secured:    store.Covers(service.route.Host),
			Targets:    []TargetStatus{},
		}
		for _, target := range service.lb.Targets() {
			status.Targets = append(status.Targets, TargetStatus{Address: target.Address(), State: target.State().String()})
		}
		result = append(result, status)
	}
	return result
}
