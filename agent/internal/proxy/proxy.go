package proxy

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"net"
	"net/http"
	goruntime "runtime"
	"sync"
	"time"

	"github.com/fastploy/fastploy/agent/internal/bundle"
	"github.com/fastploy/fastploy/agent/internal/hostpolicy"
	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	"github.com/fastploy/fastploy/agent/internal/work"
)

// Prefix is where agent:80 serves the proxy's request statistics, which the control plane's usage sampler reads.
const Prefix = "/v1/proxy/"

const syncEvery = 5 * time.Second

// upgradeLimit is how long a reloaded proxy may take, by default, before the process that answers its control socket
// runs the new binary.
const upgradeLimit = 30 * time.Second

// Proxy is the Agent's side of fastploy-proxy.
type Proxy struct {
	Paths Paths
	Host  hostpolicy.Host
	// Bundle is the Server bundle installed, nil before the first; bundle.Store.Current.
	Bundle func() (*bundle.Bundle, error)
	// Program is a runtime program the installed bundle keeps for this Server, which bundle.apply downloaded and
	// checked; bundle.Store.Program.
	Program func(name string) ([]byte, error)
	// Open opens a key sealed to this Server.
	Open func(sealed []byte) ([]byte, error)
	// Pause is how long an upgrade waits before it asks the proxy again; a second when zero.
	Pause time.Duration
	// Limit is how long a reloaded proxy may take to run the new binary; upgradeLimit when zero.
	Limit time.Duration

	// upgrading keeps the binary's installation to one at a time: the loop's and proxy.upgrade's.
	upgrading sync.Mutex
	lock      sync.Mutex
	// binarySHA256 is the SHA-256 of the binary this Agent last installed or checked, so a check does not hash it
	// every few seconds.
	binarySHA256 string
}

// Installed reports whether install step 10 put the unit in place, which the Agent names as its proxy capability.
func (p *Proxy) Installed() bool {
	_, err := p.Host.Stat(p.Paths.Unit)
	return err == nil
}

// Execute is the proxy.config work: the Agent refuses a document it cannot serve, keeps the one it accepts, and
// answers SUCCEEDED once fastploy-proxy applied it.
func (p *Proxy) Execute(ctx context.Context, item v1.Work, payload any) work.Outcome {
	config := payload.(*v1.ProxyConfig)
	if item.Revision == nil {
		return work.Failed(errors.New("the proxy document has no revision"))
	}
	if err := Validate(*config); err != nil {
		return work.Failed(err)
	}
	desired := Desired{Revision: *item.Revision, Config: *config}
	if _, _, err := render(desired, p.Paths.Certificates, p.Open); err != nil {
		return work.Failed(err)
	}
	data, err := json.Marshal(desired)
	if err != nil {
		return work.Failed(err)
	}
	if err := p.Host.WriteFile(p.Paths.Desired, data, 0o600); err != nil {
		return work.Failed(fmt.Errorf("the proxy document was not kept: %w", err))
	}
	if err := p.push(ctx, desired); err != nil {
		return work.Failed(fmt.Errorf("the proxy document %s is kept, but fastploy-proxy did not apply it: %w",
			desired.Revision, err))
	}
	return work.Outcome{State: v1.ResultSucceeded, Output: fmt.Sprintf(
		"Proxy revision %s applied: %d routes, %d TCP routes, %d certificates.",
		desired.Revision, len(config.Routes), len(config.TCPRoutes), len(config.Certificates))}
}

// Run keeps the proxy in step until ctx ends: the binary of the installed Server bundle, upgraded in place, and the
// kept document, handed over again whenever the proxy serves another revision, as after a reboot cleared its
// certificates.
func (p *Proxy) Run(ctx context.Context) {
	ticker := time.NewTicker(syncEvery)
	defer ticker.Stop()
	for {
		if p.Installed() {
			if err := p.sync(ctx); err != nil && ctx.Err() == nil {
				slog.Warn("fastploy-proxy is not in step yet", "error", err)
			}
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

func (p *Proxy) sync(ctx context.Context) error {
	if err := p.ensureBinary(ctx); err != nil {
		return err
	}
	desired, err := LoadDesired(p.Paths.Desired)
	if err != nil || desired == nil {
		return err
	}
	status, err := p.status(ctx)
	if err != nil {
		return err
	}
	if status.Revision == desired.Revision && !p.certificatesMissing(*desired) {
		return nil
	}
	return p.push(ctx, *desired)
}

// certificatesMissing reports whether a certificate file of the kept document is gone, as after a reboot cleared
// /run: the proxy restored its own state, with the same revision but without those certificates.
func (p *Proxy) certificatesMissing(desired Desired) bool {
	for _, certificate := range desired.Config.Certificates {
		base := certificateBase(p.Paths.Certificates, certificate.ID)
		for _, path := range []string{base + ".crt", base + ".key"} {
			if _, err := p.Host.Stat(path); err != nil {
				return true
			}
		}
	}
	return false
}

// ensureBinary starts fastploy-proxy where none runs, from the installed Server bundle's binary: the copy bundle.apply
// downloaded and kept, checked against the bundle's SHA-256 and size. A proxy that runs keeps its binary until
// proxy.upgrade (Upgrade), which the control plane sends one drained Server at a time.
func (p *Proxy) ensureBinary(ctx context.Context) error {
	p.upgrading.Lock()
	defer p.upgrading.Unlock()
	current, pin, err := p.pinned()
	if err != nil || current == nil {
		return err
	}
	p.lock.Lock()
	known := p.binarySHA256
	p.lock.Unlock()
	if known == "" {
		known = p.installedSHA256()
	}
	if known == pin.SHA256 {
		p.remember(known)
		return nil
	}
	if p.active(ctx) {
		return nil
	}
	data, err := p.binary(current, pin)
	if err != nil {
		return err
	}
	slog.Info("fastploy-proxy starts", "version", current.Version)
	return p.install(ctx, data)
}

// pinned is the installed bundle and its fastploy-proxy for this Server's architecture; a nil bundle before the first
// one or while it ships none.
func (p *Proxy) pinned() (*bundle.Bundle, bundle.Binary, error) {
	current, err := p.Bundle()
	if err != nil || current == nil {
		return nil, bundle.Binary{}, err
	}
	pin, ok := current.Runtime.Proxy.Binaries[goruntime.GOARCH]
	if !ok {
		return nil, bundle.Binary{}, nil
	}
	return current, pin, nil
}

// binary is the bundle's fastploy-proxy, checked against its pin.
func (p *Proxy) binary(current *bundle.Bundle, pin bundle.Binary) ([]byte, error) {
	data, err := p.Program("fastploy-proxy")
	if err != nil {
		return nil, fmt.Errorf("fastploy-proxy %s is not in the Server bundle yet: %w", current.Version, err)
	}
	if sha256Hex(data) != pin.SHA256 || int64(len(data)) != pin.Size {
		return nil, fmt.Errorf("fastploy-proxy %s does not match the Server bundle", current.Version)
	}
	return data, nil
}

func (p *Proxy) active(ctx context.Context) bool {
	_, err := p.Host.Run(ctx, "systemctl", "is-active", "--quiet", Unit)
	return err == nil
}

// install writes the binary in place and has the proxy take it: a running proxy re-executes it with a reload that
// hands every listener to the new process, so no connection drops; a stopped one starts.
func (p *Proxy) install(ctx context.Context, data []byte) error {
	if err := p.Host.WriteFile(p.Paths.Binary, data, 0o755); err != nil {
		return err
	}
	p.remember(sha256Hex(data))
	if p.active(ctx) {
		_, err := p.Host.Run(ctx, "systemctl", "reload", Unit)
		return err
	}
	_, err := p.Host.Run(ctx, "systemctl", "restart", Unit)
	return err
}

// Upgrade is proxy.upgrade: fastploy-proxy takes over from the binary of the Server bundle installed,
// which must be the item's version. The proxy reloads, handing every listener to the new process, and the item
// succeeds once the proxy that answers the control socket runs the pinned binary. One that has not within 30 seconds
// gets the previous binary back, and the item fails saying so.
func (p *Proxy) Upgrade(ctx context.Context, _ v1.Work, payload any) work.Outcome {
	desired := payload.(*v1.ProxyUpgrade)
	p.upgrading.Lock()
	defer p.upgrading.Unlock()
	current, pin, err := p.pinned()
	if err != nil {
		return work.Failed(err)
	}
	if current == nil || current.Version != desired.Version {
		return work.Failed(fmt.Errorf("the Server bundle installed ships no fastploy-proxy %s for %s",
			desired.Version, goruntime.GOARCH))
	}
	runs := func(status proxyStatus) bool { return status.BinarySHA256 == pin.SHA256 }
	if status, err := p.status(ctx); err == nil && runs(status) {
		p.remember(pin.SHA256)
		return work.Outcome{State: v1.ResultSucceeded, Output: "fastploy-proxy " + desired.Version + " runs already."}
	}
	data, err := p.binary(current, pin)
	if err != nil {
		return work.Failed(err)
	}
	previous, err := p.Host.ReadFile(p.Paths.Binary)
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return work.Failed(fmt.Errorf("the running fastploy-proxy could not be kept to go back to: %w", err))
	}
	err = p.install(ctx, data)
	if err == nil {
		err = p.waitFor(ctx, runs)
	}
	if err != nil {
		return work.Failed(p.restore(ctx, desired.Version, previous, err))
	}
	slog.Info("fastploy-proxy upgraded in place", "version", desired.Version)
	return work.Outcome{State: v1.ResultSucceeded,
		Output: "fastploy-proxy " + desired.Version + " took over every listener."}
}

// restore puts the binary that ran before a failed upgrade back and has the proxy run it again.
func (p *Proxy) restore(ctx context.Context, version string, previous []byte, cause error) error {
	failed := fmt.Errorf("fastploy-proxy %s did not take over: %w", version, cause)
	if previous == nil {
		return failed
	}
	if err := p.install(ctx, previous); err != nil {
		return fmt.Errorf("%w; the previous fastploy-proxy was not put back: %w", failed, err)
	}
	if err := p.waitFor(ctx, func(proxyStatus) bool { return true }); err != nil {
		return fmt.Errorf("%w; the previous fastploy-proxy is back in place, but %w", failed, err)
	}
	return fmt.Errorf("%w, so the previous fastploy-proxy runs again", failed)
}

// waitFor asks the proxy's control socket until its answer is the one wanted, at most upgradeLimit.
func (p *Proxy) waitFor(ctx context.Context, wanted func(proxyStatus) bool) error {
	pause, limit := p.Pause, p.Limit
	if pause == 0 {
		pause = time.Second
	}
	if limit == 0 {
		limit = upgradeLimit
	}
	deadline := time.Now().Add(limit)
	for {
		status, err := p.status(ctx)
		if err == nil && wanted(status) {
			return nil
		}
		if time.Now().After(deadline) {
			if err != nil {
				return fmt.Errorf("it did not answer within %s: %w", limit, err)
			}
			return fmt.Errorf("the process that answers after %s runs another binary", limit)
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(pause):
		}
	}
}

func sha256Hex(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func (p *Proxy) installedSHA256() string {
	data, err := p.Host.ReadFile(p.Paths.Binary)
	if err != nil {
		return ""
	}
	return sha256Hex(data)
}

func (p *Proxy) remember(sum string) {
	p.lock.Lock()
	p.binarySHA256 = sum
	p.lock.Unlock()
}

// push writes the certificates and hands the rendered document to the proxy.
func (p *Proxy) push(ctx context.Context, desired Desired) error {
	document, files, err := render(desired, p.Paths.Certificates, p.Open)
	if err != nil {
		return err
	}
	for _, f := range files {
		current, err := p.Host.ReadFile(f.path)
		if err == nil && bytes.Equal(current, f.content) {
			continue
		}
		if err != nil && !errors.Is(err, fs.ErrNotExist) {
			return err
		}
		if err := p.Host.WriteFile(f.path, f.content, 0o600); err != nil {
			return err
		}
	}
	return p.control(ctx, http.MethodPut, "/config", document)
}

// proxyStatus is what the Agent reads of the proxy's status: the revision it serves and the binary it runs.
type proxyStatus struct {
	Revision     string `json:"revision"`
	BinarySHA256 string `json:"binarySHA256"`
}

func (p *Proxy) status(ctx context.Context) (proxyStatus, error) {
	var status proxyStatus
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://proxy/status", nil)
	if err != nil {
		return status, err
	}
	response, err := p.controlClient().Do(request)
	if err != nil {
		return status, fmt.Errorf("fastploy-proxy does not answer: %w", err)
	}
	defer response.Body.Close()
	return status, json.NewDecoder(response.Body).Decode(&status)
}

// control sends a request to the proxy's control socket: an error when it does not answer or refuses.
func (p *Proxy) control(ctx context.Context, method, path string, body []byte) error {
	request, err := http.NewRequestWithContext(ctx, method, "http://proxy"+path, bytes.NewReader(body))
	if err != nil {
		return err
	}
	response, err := p.controlClient().Do(request)
	if err != nil {
		return fmt.Errorf("fastploy-proxy does not answer: %w", err)
	}
	defer response.Body.Close()
	answer, _ := io.ReadAll(io.LimitReader(response.Body, 64<<10))
	if response.StatusCode == http.StatusOK {
		return nil
	}
	var refusal struct {
		Error string `json:"error"`
	}
	if json.Unmarshal(answer, &refusal) == nil && refusal.Error != "" {
		return fmt.Errorf("fastploy-proxy refused it: %s", refusal.Error)
	}
	return fmt.Errorf("fastploy-proxy answered %d", response.StatusCode)
}

func (p *Proxy) controlClient() *http.Client {
	return &http.Client{
		// Applying waits for new targets' health checks, which the document bounds.
		Timeout: 2 * time.Minute,
		Transport: &http.Transport{
			DisableKeepAlives: true,
			DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
				return (&net.Dialer{}).DialContext(ctx, "unix", p.Paths.Control)
			},
		},
	}
}

// Streams serves GET /v1/proxy/stats: each App's request rate, latency percentiles, open requests and the requests
// its traffic protection refused (429 and 403) over the last minute, as the proxy counts them, for the control
// plane's usage sampler and autoscaling.
func (p *Proxy) Streams() http.Handler {
	client := &http.Client{Timeout: 10 * time.Second}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet || r.URL.Path != Prefix+"stats" {
			http.NotFound(w, r)
			return
		}
		request, err := http.NewRequestWithContext(r.Context(), http.MethodGet, "http://"+p.Paths.Metrics+"/stats", nil)
		if err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		response, err := client.Do(request)
		if err != nil {
			http.Error(w, "fastploy-proxy does not answer", http.StatusServiceUnavailable)
			return
		}
		defer response.Body.Close()
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(response.StatusCode)
		_, _ = io.Copy(w, io.LimitReader(response.Body, 8<<20))
	})
}
