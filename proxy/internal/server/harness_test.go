package server

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/fastploy/fastploy/proxy/internal/config"
	"github.com/fastploy/fastploy/proxy/internal/testcert"
	"github.com/fastploy/fastploy/proxy/internal/upgrade"
)

// testProxy is a running proxy on loopback ports, with its control socket and a certificate directory.
type testProxy struct {
	t         testing.TB
	server    *Server
	config    Config
	certDir   string
	httpAddr  string
	httpsAddr string
	control   *http.Client
}

func startTestProxy(t testing.TB) *testProxy {
	t.Helper()

	dir := t.TempDir()
	return startTestProxyWithConfig(t, Config{
		HTTPAddr:           "127.0.0.1:0",
		HTTPSAddr:          "127.0.0.1:0",
		MetricsAddr:        "127.0.0.1:0",
		ControlSocket:      shortSocketPath(t),
		StatePath:          filepath.Join(dir, "proxy.json"),
		TCPBind:            "127.0.0.1",
		ReadHeaderTimeout:  DefaultReadHeaderTimeout,
		IdleTimeout:        DefaultIdleTimeout,
		RequestBodyTimeout: DefaultRequestBodyTimeout,
	}, dir)
}

// shortSocketPath is a socket path within the 104 bytes macOS allows.
func shortSocketPath(t testing.TB) string {
	t.Helper()
	dir, err := os.MkdirTemp("", "fp")
	require.NoError(t, err)
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	return filepath.Join(dir, "c.sock")
}

func startTestProxyWithConfig(t testing.TB, cfg Config, certDir string) *testProxy {
	t.Helper()

	upgrader, err := upgrade.New()
	require.NoError(t, err)
	server := New(cfg, upgrader)
	require.NoError(t, server.Start())
	t.Cleanup(server.Shutdown)

	p := &testProxy{
		t:       t,
		server:  server,
		config:  cfg,
		certDir: certDir,
		control: &http.Client{Transport: &http.Transport{
			DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
				return (&net.Dialer{}).DialContext(ctx, "unix", cfg.ControlSocket)
			},
		}},
	}
	p.httpAddr = upgrader.Addr("http")
	p.httpsAddr = upgrader.Addr("https")
	return p
}

// cert writes a certificate for names and returns its document entry.
func (p *testProxy) cert(id string, names ...string) config.Certificate {
	certFile, keyFile := testcert.Write(p.t, p.certDir, id, names...)
	return config.Certificate{ID: id, CertFile: certFile, KeyFile: keyFile}
}

// apply sends a document over the control socket and returns the status and body.
func (p *testProxy) apply(doc any) (int, string) {
	p.t.Helper()

	data, err := json.Marshal(doc)
	require.NoError(p.t, err)
	req, err := http.NewRequest(http.MethodPut, "http://proxy/config", bytes.NewReader(data))
	require.NoError(p.t, err)
	resp, err := p.control.Do(req)
	require.NoError(p.t, err)
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, string(body)
}

func (p *testProxy) mustApply(doc *config.Document) {
	p.t.Helper()

	status, body := p.apply(doc)
	require.Equal(p.t, http.StatusOK, status, body)
}

func (p *testProxy) status() Status {
	p.t.Helper()

	resp, err := p.control.Get("http://proxy/status")
	require.NoError(p.t, err)
	defer resp.Body.Close()
	var status Status
	require.NoError(p.t, json.NewDecoder(resp.Body).Decode(&status))
	return status
}

// client sends every request to the proxy's HTTPS or HTTP port, whatever the URL's host, with that host as SNI.
func (p *testProxy) client() *http.Client {
	return &http.Client{
		Timeout: 10 * time.Second,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			return http.ErrUseLastResponse
		},
		Transport: &http.Transport{
			TLSClientConfig: &tls.Config{InsecureSkipVerify: true},
			DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
				target := p.httpAddr
				if strings.HasSuffix(addr, ":443") {
					target = p.httpsAddr
				}
				return (&net.Dialer{}).DialContext(ctx, network, target)
			},
		},
	}
}

func (p *testProxy) get(url string, headers ...string) (*http.Response, string) {
	p.t.Helper()
	return p.do(http.MethodGet, url, headers...)
}

func (p *testProxy) do(method, url string, headers ...string) (*http.Response, string) {
	p.t.Helper()

	req, err := http.NewRequest(method, url, nil)
	require.NoError(p.t, err)
	for i := 0; i+1 < len(headers); i += 2 {
		req.Header.Set(headers[i], headers[i+1])
	}
	resp, err := p.client().Do(req)
	require.NoError(p.t, err)
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	return resp, string(body)
}

// backend is an App Replica that answers with its name.
func backend(t testing.TB, name string) (*httptest.Server, string) {
	t.Helper()
	return testBackendWithHandler(t, func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprintf(w, "%s %s", name, r.Header.Get("X-Forwarded-For"))
	})
}

func route(id, host string, targets ...string) config.Route {
	r := config.Route{ID: id, AppID: "app-" + id, Host: host, PathPrefix: "/", HealthCheck: config.HealthCheck{Interval: config.Duration(50 * time.Millisecond)}}
	for _, target := range targets {
		r.Targets = append(r.Targets, config.Target{Address: target})
	}
	return r
}

func document(revision string, routes ...config.Route) *config.Document {
	return &config.Document{Revision: revision, Routes: routes, HealthTimeout: config.Duration(5 * time.Second)}
}
