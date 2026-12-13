package proxy

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	goruntime "runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/fastploy/fastploy/agent/internal/bundle"
	"github.com/fastploy/fastploy/agent/internal/hostpolicy"
	"github.com/fastploy/fastploy/agent/internal/identity"
	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	"github.com/fastploy/fastploy/agent/internal/statefile"
)

// host writes real files and records the programs it is asked to run.
type host struct {
	hostpolicy.Host
	lock     sync.Mutex
	commands []string
	failing  map[string]bool
	// ran is told each command after it ran, as systemd's reload starts the proxy's new process.
	then func(command string)
}

func (h *host) Run(_ context.Context, name string, args ...string) ([]byte, error) {
	command := strings.Join(append([]string{name}, args...), " ")
	h.lock.Lock()
	h.commands = append(h.commands, command)
	failing, then := h.failing[command], h.then
	h.lock.Unlock()
	if failing {
		return nil, errors.New("exit status 3")
	}
	if then != nil {
		then(command)
	}
	return nil, nil
}

func (h *host) ran() []string {
	h.lock.Lock()
	defer h.lock.Unlock()
	return append([]string(nil), h.commands...)
}

// fakeProxy answers on a control socket as fastploy-proxy does, keeping the last document it was given.
type fakeProxy struct {
	lock     sync.Mutex
	revision string
	document map[string]any
	refuse   string
	// binary is the SHA-256 of the binary the fake process runs.
	binary string
}

// runs has the fake process run the binary sum, as a reload that took over does.
func (f *fakeProxy) runs(sum string) {
	f.lock.Lock()
	defer f.lock.Unlock()
	f.binary = sum
}

func (f *fakeProxy) serve(t *testing.T, socket string) {
	listener, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	server := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.lock.Lock()
		defer f.lock.Unlock()
		switch {
		case r.Method == http.MethodPut && r.URL.Path == "/config":
			if f.refuse != "" {
				w.WriteHeader(http.StatusConflict)
				_ = json.NewEncoder(w).Encode(map[string]string{"error": f.refuse})
				return
			}
			body, _ := io.ReadAll(r.Body)
			f.document = map[string]any{}
			_ = json.Unmarshal(body, &f.document)
			f.revision, _ = f.document["revision"].(string)
			_ = json.NewEncoder(w).Encode(map[string]string{"revision": f.revision})
		case r.Method == http.MethodGet && r.URL.Path == "/status":
			_ = json.NewEncoder(w).Encode(map[string]string{"revision": f.revision, "binarySHA256": f.binary})
		default:
			http.NotFound(w, r)
		}
	})}
	go func() { _ = server.Serve(listener) }()
	t.Cleanup(func() { _ = server.Close() })
}

type fixture struct {
	proxy    *Proxy
	host     *host
	fake     *fakeProxy
	identity *identity.Identity
	key      []byte
}

func newFixture(t *testing.T) *fixture {
	t.Helper()
	dir := t.TempDir()
	socketDir, err := os.MkdirTemp("", "fpx")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(socketDir) })
	id, err := identity.Generate()
	if err != nil {
		t.Fatal(err)
	}
	paths := Paths{
		Binary:       filepath.Join(dir, "bin", "fastploy-proxy"),
		Unit:         filepath.Join(dir, "fastploy-proxy.service"),
		Desired:      filepath.Join(dir, "proxy", "desired.json"),
		Certificates: filepath.Join(dir, "certs"),
		Control:      filepath.Join(socketDir, "c.sock"),
		State:        filepath.Join(dir, "state", "proxy.json"),
		Metrics:      "127.0.0.1:1",
	}
	h := &host{Host: hostpolicy.SystemHost(), failing: map[string]bool{}}
	f := &fixture{
		proxy: &Proxy{Paths: paths, Host: h, Open: id.Open,
			Bundle:  func() (*bundle.Bundle, error) { return nil, nil },
			Program: func(string) ([]byte, error) { return nil, errors.New("no bundle in this test") }},
		host: h, fake: &fakeProxy{}, identity: id, key: privateKey(t),
	}
	f.fake.serve(t, paths.Control)
	return f
}

func privateKey(t *testing.T) []byte {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	der, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		t.Fatal(err)
	}
	return pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der})
}

func (f *fixture) config(t *testing.T) *v1.ProxyConfig {
	t.Helper()
	sealed, err := identity.Seal(f.identity.SealingKey(), f.key)
	if err != nil {
		t.Fatal(err)
	}
	compute := "compute"
	path := "/up"
	concurrent := 100
	return &v1.ProxyConfig{
		CloudflareRanges:   []string{"173.245.48.0/20"},
		DefaultCertificate: &compute,
		Certificates: []v1.ProxyCertificate{{ID: compute, Chain: "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n",
			SealedKey: base64.StdEncoding.EncodeToString(sealed)}},
		Blocking:     v1.ProxyBlocking{Countries: []string{"KP"}, Addresses: []string{"203.0.113.0/24"}},
		DrainSeconds: 30,
		Routes: []v1.ProxyRoute{{ID: "route-1", App: "app-1", Host: "web.c1.fastploy.app", PathPrefix: "/",
			Targets:     []v1.ProxyTarget{{Address: "10.42.6.12:3000", Server: "test-bed-2"}},
			HealthCheck: v1.ProxyHealthCheck{Path: &path, IntervalSeconds: 1, TimeoutSeconds: 5},
			Traffic: v1.ProxyTraffic{AllowedAddresses: []string{}, SecurityHeaders: true,
				Limit: &v1.ProxyLimit{Average: 30, PeriodSeconds: 1, Burst: 300, Concurrent: &concurrent}}}},
		TCPRoutes: []v1.ProxyTCPRoute{{ID: "db-1", App: "app-2", Protocol: "tls", Port: 5432, Host: "db.c1.fastploy.app",
			Targets: []v1.ProxyTarget{{Address: "10.42.6.20:5432", Server: "test-bed-1"}}}},
	}
}

func item(revision string) v1.Work {
	return v1.Work{ID: "work-1", Kind: v1.KindProxyConfig, Revision: &revision}
}

func TestExecuteKeepsOpensAndHandsTheDocumentToTheProxy(t *testing.T) {
	f := newFixture(t)
	outcome := f.proxy.Execute(context.Background(), item("r1"), f.config(t))
	if outcome.State != v1.ResultSucceeded {
		t.Fatalf("outcome %+v", outcome)
	}

	kept, err := LoadDesired(f.proxy.Paths.Desired)
	if err != nil || kept == nil || kept.Revision != "r1" {
		t.Fatalf("kept %+v, %v", kept, err)
	}
	if info, err := os.Stat(f.proxy.Paths.Desired); err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("the kept document is not 0600: %v", err)
	}
	if strings.Contains(readFile(t, f.proxy.Paths.Desired), "PRIVATE KEY") {
		t.Fatal("the kept document holds an opened key")
	}

	document := f.fake.document
	certificates := document["certificates"].([]any)
	keyFile := certificates[0].(map[string]any)["keyFile"].(string)
	if readFile(t, keyFile) != string(f.key) {
		t.Fatal("the key file is not the opened key")
	}
	if !strings.HasPrefix(keyFile, f.proxy.Paths.Certificates+string(os.PathSeparator)) {
		t.Fatalf("the key file %s is outside the certificate directory", keyFile)
	}
	want := map[string]any{
		"revision":           "r1",
		"defaultCertificate": "compute",
		"drainTimeout":       "30s",
		"trustedProxies":     map[string]any{"cloudflare": []any{"173.245.48.0/20"}},
		"blocking":           map[string]any{"countries": []any{"KP"}, "addresses": []any{"203.0.113.0/24"}},
	}
	for name, value := range want {
		if !jsonEqual(document[name], value) {
			t.Errorf("%s: %v, want %v", name, document[name], value)
		}
	}
	route := document["routes"].([]any)[0].(map[string]any)
	wantRoute := map[string]any{
		"id": "route-1", "appId": "app-1", "host": "web.c1.fastploy.app", "pathPrefix": "/", "throughCloudflare": false,
		"targets":     []any{map[string]any{"address": "10.42.6.12:3000", "serverId": "test-bed-2"}},
		"healthCheck": map[string]any{"path": "/up", "interval": "1s", "timeout": "5s"},
		"traffic": map[string]any{"allowedAddresses": []any{}, "securityHeaders": true,
			"limit": map[string]any{"average": 30.0, "period": "1s", "burst": 300.0, "concurrent": 100.0}},
	}
	if !jsonEqual(route, wantRoute) {
		t.Errorf("route %v, want %v", route, wantRoute)
	}
	tcp := document["tcpRoutes"].([]any)[0].(map[string]any)
	if tcp["port"] != 5432.0 || tcp["host"] != "db.c1.fastploy.app" || tcp["protocol"] != "tls" ||
		!jsonEqual(tcp["allowedAddresses"], []any{}) {
		t.Errorf("tcp route %v", tcp)
	}
}

func TestExecuteRefusesWhatTheProxyCannotServe(t *testing.T) {
	f := newFixture(t)
	duplicate := f.config(t)
	duplicate.Certificates = append(duplicate.Certificates, duplicate.Certificates[0])
	missingDefault := f.config(t)
	other := "other"
	missingDefault.DefaultCertificate = &other
	foreign := f.config(t)
	stranger, _ := identity.Generate()
	sealed, _ := identity.Seal(stranger.SealingKey(), f.key)
	foreign.Certificates[0].SealedKey = base64.StdEncoding.EncodeToString(sealed)
	badRange := f.config(t)
	badRange.CloudflareRanges = []string{"not a range"}
	unknownProtocol := f.config(t)
	unknownProtocol.TCPRoutes[0].Protocol = "smtp"
	unknownProtection := f.config(t)
	unknownProtection.Routes[0].Protection = &v1.ProxyProtection{Kind: "magic"}
	teamWithoutVerify := f.config(t)
	teamWithoutVerify.Routes[0].Protection = &v1.ProxyProtection{Kind: "team"}

	for name, config := range map[string]*v1.ProxyConfig{
		"duplicate": duplicate, "missing default": missingDefault, "foreign key": foreign, "bad range": badRange,
		"unknown protocol": unknownProtocol, "unknown protection": unknownProtection,
		"team without a verify address": teamWithoutVerify,
	} {
		outcome := f.proxy.Execute(context.Background(), item("r1"), config)
		if outcome.State != v1.ResultFailed {
			t.Errorf("%s: %+v", name, outcome)
		}
	}
	if _, err := os.Stat(f.proxy.Paths.Desired); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("a refused document was kept")
	}

	f.fake.refuse = `certificate "compute": no such file`
	outcome := f.proxy.Execute(context.Background(), item("r2"), f.config(t))
	if outcome.State != v1.ResultFailed || !strings.Contains(outcome.Error, "fastploy-proxy refused it") {
		t.Fatalf("outcome %+v", outcome)
	}
}

func TestSyncHandsTheDocumentAgainWhenTheProxyServesAnother(t *testing.T) {
	f := newFixture(t)
	if outcome := f.proxy.Execute(context.Background(), item("r1"), f.config(t)); outcome.State != v1.ResultSucceeded {
		t.Fatalf("outcome %+v", outcome)
	}
	// In step: nothing is handed over again.
	f.fake.document = nil
	if err := f.proxy.sync(context.Background()); err != nil || f.fake.document != nil {
		t.Fatalf("handed over a document the proxy serves: %v", err)
	}

	// A reboot: the proxy restores its own state, the same revision, but its certificates are gone with /run.
	if err := os.RemoveAll(f.proxy.Paths.Certificates); err != nil {
		t.Fatal(err)
	}
	if err := f.proxy.sync(context.Background()); err != nil {
		t.Fatal(err)
	}
	if f.fake.document == nil || f.fake.revision != "r1" {
		t.Fatalf("the document was not handed over again: %q", f.fake.revision)
	}
	if _, err := os.Stat(f.proxy.Paths.Certificates); err != nil {
		t.Fatal("the certificates were not written again")
	}

	// A proxy that serves another revision, as one whose state was lost, gets the kept one.
	f.fake.revision = ""
	if err := f.proxy.sync(context.Background()); err != nil || f.fake.revision != "r1" {
		t.Fatalf("the proxy serves %q: %v", f.fake.revision, err)
	}
}

func TestEnsureBinaryInstallsAndUpgradesFromTheBundle(t *testing.T) {
	f := newFixture(t)
	binary := []byte("fastploy-proxy 1")
	sum := sha256.Sum256(binary)
	current := &bundle.Bundle{Version: "0.70.0"}
	current.Runtime.Proxy.Binaries = map[string]bundle.Binary{
		goruntime.GOARCH: {SHA256: hex.EncodeToString(sum[:]), Size: int64(len(binary))},
	}
	f.proxy.Bundle = func() (*bundle.Bundle, error) { return current, nil }
	var fetched []string
	f.proxy.Program = func(name string) ([]byte, error) {
		fetched = append(fetched, name)
		return binary, nil
	}
	f.host.failing["systemctl is-active --quiet "+Unit] = true

	if err := f.proxy.ensureBinary(context.Background()); err != nil {
		t.Fatal(err)
	}
	if readFile(t, f.proxy.Paths.Binary) != string(binary) {
		t.Fatal("the binary was not installed")
	}
	if len(fetched) != 1 || fetched[0] != "fastploy-proxy" {
		t.Fatalf("fetched %v", fetched)
	}
	if ran := f.host.ran(); ran[len(ran)-1] != "systemctl restart "+Unit {
		t.Fatalf("ran %v", ran)
	}

	// The same bundle again changes nothing.
	if err := f.proxy.ensureBinary(context.Background()); err != nil || len(fetched) != 1 {
		t.Fatalf("fetched again: %v, %v", fetched, err)
	}

	// A new bundle leaves a running proxy alone: proxy.upgrade takes it over.
	binary = []byte("fastploy-proxy 2")
	sum = sha256.Sum256(binary)
	current = &bundle.Bundle{Version: "0.71.0"}
	current.Runtime.Proxy.Binaries = map[string]bundle.Binary{
		goruntime.GOARCH: {SHA256: hex.EncodeToString(sum[:]), Size: int64(len(binary))},
	}
	f.host.failing = map[string]bool{}
	before := len(f.host.ran())
	if err := f.proxy.ensureBinary(context.Background()); err != nil {
		t.Fatal(err)
	}
	if ran := f.host.ran()[before:]; len(ran) != 1 || ran[0] != "systemctl is-active --quiet "+Unit ||
		readFile(t, f.proxy.Paths.Binary) != "fastploy-proxy 1" {
		t.Fatalf("ran %v", ran)
	}

	// A stopped proxy starts from it, but never from bytes that differ from the pin.
	f.host.failing["systemctl is-active --quiet "+Unit] = true
	current.Runtime.Proxy.Binaries[goruntime.GOARCH] = bundle.Binary{SHA256: strings.Repeat("0", 64), Size: 3}
	if err := f.proxy.ensureBinary(context.Background()); err == nil {
		t.Fatal("a binary that differs from the bundle was accepted")
	}
	if readFile(t, f.proxy.Paths.Binary) != "fastploy-proxy 1" {
		t.Fatal("the installed binary changed")
	}
}

// upgradeFixture is a proxy running "fastploy-proxy 1" whose installed Server bundle 0.71.0 pins "fastploy-proxy 2".
func upgradeFixture(t *testing.T) (*fixture, string, string) {
	t.Helper()
	f := newFixture(t)
	f.proxy.Pause, f.proxy.Limit = time.Millisecond, 50*time.Millisecond
	old, next := []byte("fastploy-proxy 1"), []byte("fastploy-proxy 2")
	if err := os.MkdirAll(filepath.Dir(f.proxy.Paths.Binary), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(f.proxy.Paths.Binary, old, 0o755); err != nil {
		t.Fatal(err)
	}
	current := &bundle.Bundle{Version: "0.71.0"}
	current.Runtime.Proxy.Binaries = map[string]bundle.Binary{
		goruntime.GOARCH: {SHA256: sha256Hex(next), Size: int64(len(next))},
	}
	f.proxy.Bundle = func() (*bundle.Bundle, error) { return current, nil }
	f.proxy.Program = func(string) ([]byte, error) { return next, nil }
	f.fake.runs(sha256Hex(old))
	return f, sha256Hex(old), sha256Hex(next)
}

func upgrade(f *fixture, version string) (string, string) {
	outcome := f.proxy.Upgrade(context.Background(), v1.Work{}, &v1.ProxyUpgrade{Version: version})
	return outcome.State, outcome.Error + outcome.Output
}

// proxy.upgrade reloads the proxy with the bundle's binary and succeeds once the new process answers.
func TestUpgradeHandsTheListenersToTheBundlesBinary(t *testing.T) {
	f, _, next := upgradeFixture(t)
	f.host.then = func(command string) {
		if command == "systemctl reload "+Unit {
			f.fake.runs(sha256Hex([]byte(readFile(t, f.proxy.Paths.Binary))))
		}
	}
	if state, message := upgrade(f, "0.71.0"); state != v1.ResultSucceeded ||
		message != "fastploy-proxy 0.71.0 took over every listener." {
		t.Fatalf("%s: %s", state, message)
	}
	if readFile(t, f.proxy.Paths.Binary) != "fastploy-proxy 2" || f.proxy.installedSHA256() != next {
		t.Fatal("the bundle's binary is not in place")
	}
	// Again, it runs already: nothing is reloaded.
	before := len(f.host.ran())
	if state, message := upgrade(f, "0.71.0"); state != v1.ResultSucceeded ||
		message != "fastploy-proxy 0.71.0 runs already." || len(f.host.ran()) != before {
		t.Fatalf("%s: %s after %v", state, message, f.host.ran()[before:])
	}
	// Another version than the bundle installed is refused.
	if state, message := upgrade(f, "0.72.0"); state != v1.ResultFailed ||
		!strings.Contains(message, "ships no fastploy-proxy 0.72.0") {
		t.Fatalf("%s: %s", state, message)
	}
}

// A new binary that does not take over within the limit is replaced by the previous one, which runs again.
func TestUpgradePutsThePreviousBinaryBackWhenTheNewOneDoesNotTakeOver(t *testing.T) {
	f, old, _ := upgradeFixture(t)
	state, message := upgrade(f, "0.71.0")
	if state != v1.ResultFailed || message != "fastploy-proxy 0.71.0 did not take over: the process that answers "+
		"after 50ms runs another binary, so the previous fastploy-proxy runs again" {
		t.Fatalf("%s: %s", state, message)
	}
	if readFile(t, f.proxy.Paths.Binary) != "fastploy-proxy 1" || f.proxy.installedSHA256() != old {
		t.Fatal("the previous binary is not back")
	}
	if ran := f.host.ran(); ran[len(ran)-1] != "systemctl reload "+Unit {
		t.Fatalf("ran %v", ran)
	}
}

func TestInstallUnitAndUninstall(t *testing.T) {
	f := newFixture(t)
	installed, err := UnitInstalled(f.host, f.proxy.Paths)
	if err != nil || installed {
		t.Fatalf("installed %v, %v", installed, err)
	}
	if err := InstallUnit(context.Background(), f.host, f.proxy.Paths); err != nil {
		t.Fatal(err)
	}
	// Without its binary, the unit waits for the Server bundle.
	if ran := strings.Join(f.host.ran(), "\n"); strings.Contains(ran, "restart") {
		t.Fatalf("started without a binary: %s", ran)
	}
	unit := readFile(t, f.proxy.Paths.Unit)
	for _, line := range []string{"Type=notify", "NotifyAccess=all", "ExecReload=/bin/kill -HUP $MAINPID",
		"ConditionPathExists=" + f.proxy.Paths.Binary, "CapabilityBoundingSet=CAP_NET_BIND_SERVICE",
		"-control " + f.proxy.Paths.Control, "RuntimeDirectoryPreserve=yes"} {
		if !strings.Contains(unit, line) {
			t.Errorf("the unit lacks %q", line)
		}
	}
	if !f.proxy.Installed() {
		t.Fatal("the Agent does not see the unit")
	}
	if installed, _ := UnitInstalled(f.host, f.proxy.Paths); !installed {
		t.Fatal("the unit written is not the unit expected")
	}
	if err := Uninstall(context.Background(), f.host, f.proxy.Paths); err != nil {
		t.Fatal(err)
	}
	if f.proxy.Installed() {
		t.Fatal("the unit is still there")
	}
	if ran := strings.Join(f.host.ran(), "\n"); !strings.Contains(ran, "rm -rf -- "+filepath.Dir(f.proxy.Paths.Desired)) {
		t.Errorf("the Agent's directory for the proxy stays: %s", ran)
	}
	// With the binary in place, as when the bundle came first, the proxy starts at once.
	if err := f.host.WriteFile(f.proxy.Paths.Binary, []byte("proxy"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := InstallUnit(context.Background(), f.host, f.proxy.Paths); err != nil {
		t.Fatal(err)
	}
	if ran := f.host.ran(); ran[len(ran)-1] != "systemctl restart "+Unit {
		t.Fatalf("ran %v", ran)
	}
	ran := strings.Join(f.host.ran(), "\n")
	for _, command := range []string{"systemctl enable " + Unit, "systemctl disable --now " + Unit} {
		if !strings.Contains(ran, command) {
			t.Errorf("did not run %q", command)
		}
	}
}

func TestStreamsServesTheProxyStatistics(t *testing.T) {
	f := newFixture(t)
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	server := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"apps":{"app-1":{"requests":5}}}`))
	})}
	go func() { _ = server.Serve(listener) }()
	t.Cleanup(func() { _ = server.Close() })
	f.proxy.Paths.Metrics = listener.Addr().String()

	response := httpGet(t, f.proxy.Streams(), Prefix+"stats")
	if response.Code != http.StatusOK || !strings.Contains(response.Body, `"app-1"`) {
		t.Fatalf("%d %s", response.Code, response.Body)
	}
	if response := httpGet(t, f.proxy.Streams(), Prefix+"other"); response.Code != http.StatusNotFound {
		t.Fatalf("%d", response.Code)
	}
}

func readFile(t *testing.T, path string) string {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

func jsonEqual(a, b any) bool {
	left, _ := json.Marshal(a)
	right, _ := json.Marshal(b)
	return string(left) == string(right)
}

func TestRenderCarriesEachRouteProtectionAndStop(t *testing.T) {
	verify, cookie := "https://app.fastploy.com/api/route-auth/verify?app=app-3", "__Host-fastploy-app-3"
	config := v1.ProxyConfig{DrainSeconds: 30, Routes: []v1.ProxyRoute{
		{ID: "open", App: "app-1", Host: "open.c1.fastploy.app", PathPrefix: "/"},
		{ID: "password", App: "app-2", Host: "password.c1.fastploy.app", PathPrefix: "/",
			Protection: &v1.ProxyProtection{Kind: "password", Logins: []v1.ProxyLogin{{Username: "team", PasswordHash: "$2b$10$hash"}}}},
		{ID: "team", App: "app-3", Host: "team.c1.fastploy.app", PathPrefix: "/",
			Protection: &v1.ProxyProtection{Kind: "team", Logins: []v1.ProxyLogin{}, VerifyURL: &verify, Cookie: &cookie}},
		{ID: "stopped", App: "app-4", Host: "stopped.c1.fastploy.app", PathPrefix: "/", Stopped: true},
	}}
	data, _, err := render(Desired{Revision: "r1", Config: config}, t.TempDir(), nil)
	if err != nil {
		t.Fatal(err)
	}
	var document struct {
		Routes []map[string]any `json:"routes"`
	}
	if err := json.Unmarshal(data, &document); err != nil {
		t.Fatal(err)
	}
	if _, ok := document.Routes[0]["protection"]; ok {
		t.Errorf("an open route has protection: %v", document.Routes[0])
	}
	if _, ok := document.Routes[0]["stopped"]; ok {
		t.Errorf("a running App's route is stopped: %v", document.Routes[0])
	}
	if document.Routes[3]["stopped"] != true {
		t.Errorf("a stopped App's route is not stopped: %v", document.Routes[3])
	}
	want := []map[string]any{
		{"kind": "password", "logins": []any{map[string]any{"username": "team", "passwordHash": "$2b$10$hash"}}},
		{"kind": "team", "logins": []any{}, "verifyUrl": "https://app.fastploy.com/api/route-auth/verify?app=app-3", "cookie": "__Host-fastploy-app-3"},
	}
	for i, protection := range want {
		if got := document.Routes[i+1]["protection"]; !jsonEqual(got, protection) {
			t.Errorf("route %d protection %v, want %v", i+1, got, protection)
		}
	}
}

// A damaged document is told from a missing one, which has the control plane send it again (agentrun), and the next one
// takes its place.
func TestADamagedDocumentIsReplacedByTheNext(t *testing.T) {
	for name, damaged := range map[string]string{"empty": "", "truncated": `{"revision":"r1","conf`,
		"garbage": strings.Repeat("\x00", 64)} {
		t.Run(name, func(t *testing.T) {
			f := newFixture(t)
			if outcome := f.proxy.Execute(context.Background(), item("r1"), f.config(t)); outcome.State != v1.ResultSucceeded {
				t.Fatalf("outcome %+v", outcome)
			}
			if err := os.WriteFile(f.proxy.Paths.Desired, []byte(damaged), 0o600); err != nil {
				t.Fatal(err)
			}
			if _, err := LoadDesired(f.proxy.Paths.Desired); !errors.Is(err, statefile.ErrDamaged) {
				t.Fatalf("loaded: %v", err)
			}
			if outcome := f.proxy.Execute(context.Background(), item("r1"), f.config(t)); outcome.State != v1.ResultSucceeded {
				t.Fatalf("outcome %+v", outcome)
			}
			if desired, err := LoadDesired(f.proxy.Paths.Desired); err != nil || desired.Revision != "r1" {
				t.Fatalf("after the next one: %+v, %v", desired, err)
			}
		})
	}
}
