// Command runtime-drill is the stand-in control plane of the runtime's drills (tools/drills/dr-runtime.sh and
// tools/drills/dr-proxy.sh): the real gateway in front of a small API that serves protocol 1's sessions, work, results
// and report.runtime without a database, on one bare test-bed Server's loopback, and a client of the runtime's streams
// through the gateway. Its admin address (127.0.0.1:3899) serves GET /runtime, report.runtime's cursor with every
// report and event it took, and POST /runtime/conflict, which makes the next events or heartbeat answer 409. It lives
// under testdata, so it never ships.
//
//	runtime-drill identity DIR                     an Agent identity enrolled with this control plane
//	runtime-drill key FILE                         a release key in FILE; prints its public half for the Agent's build
//	runtime-drill bundle VERSION ISSUED DIR        a release VERSION whose Server bundle, issued at ISSUED (RFC 3339),
//	                                               ships the runtime's programs and fastploy-proxy in DIR for amd64,
//	                                               signed with the key,
//	                                               sent as bundle.apply through the session
//	runtime-drill install-runtime                  install step 8's code, from the Server bundle the Agent keeps
//	runtime-drill uninstall-runtime                its uninstall
//	runtime-drill serve                            the control plane, which also serves the releases' files
//	runtime-drill workloads FILE                   a workloads.desired document (the payload in FILE), sent through the session
//	runtime-drill proxy FILE                       a proxy.config document (the payload in FILE), sent through the session
//	runtime-drill net FILE                         a net.config document (the payload in FILE), sent through the session
//	runtime-drill sealing-key DIR                  the sealing key of the identity in DIR
//	runtime-drill install-proxy [BINARY]           install step 10's code, with fastploy-proxy from BINARY in place, or
//	                                               without one, which the Agent then installs from the Server bundle
//	runtime-drill uninstall-proxy                  its uninstall
//	runtime-drill get PATH                         GET agent:80/PATH through the gateway
//	runtime-drill exec REPLICA ENV COMMAND...      an exec stream through the gateway; stdin is sent, then closed
//	runtime-drill seal IDENTITY FILE               the sealed bundle in FILE sealed to the identity's key and kept
//	                                               where serve answers GET /v1/artifacts/sealed.<hash>; prints the hash
//	runtime-drill forward REPLICA ENV PORT         a forward stream through the gateway: stdin is sent to the port, and
//	                                               what it answers within two seconds of the last byte is printed
package main

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	goruntime "runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	"filippo.io/age"
	"github.com/gorilla/websocket"

	"github.com/fastploy/fastploy/agent/internal/bundle"
	"github.com/fastploy/fastploy/agent/internal/gateway"
	"github.com/fastploy/fastploy/agent/internal/hostpolicy"
	"github.com/fastploy/fastploy/agent/internal/identity"
	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	"github.com/fastploy/fastploy/agent/internal/proxy"
	"github.com/fastploy/fastploy/agent/internal/release"
	"github.com/fastploy/fastploy/agent/internal/runtime"
)

const (
	serverID   = "5d8e3b21-9f4a-4b7c-8c32-6d1e8f9a0b23"
	computeID  = "7d1a0f3e-2b4c-4d6e-9f80-a1b2c3d4e5f6"
	gatewayKey = "runtime-drill-gateway-key-00000000001"
	publicAddr = "127.0.0.1:3850"
	apiAddr    = "127.0.0.1:3851"
	adminAddr  = "127.0.0.1:3899"
	internal   = "127.0.0.1:3901"
)

func main() {
	if len(os.Args) < 2 {
		fail(fmt.Errorf("usage: see the package comment"))
	}
	ctx := context.Background()
	var err error
	switch os.Args[1] {
	case "identity":
		err = writeIdentity(os.Args[2])
	case "key":
		err = writeKey(os.Args[2])
	case "bundle":
		err = sendBundle(os.Args[2], os.Args[3], os.Args[4])
	case "install-runtime":
		err = installRuntime(ctx)
	case "uninstall-runtime":
		err = runtime.Uninstall(ctx, hostpolicy.SystemHost(), runtime.SystemInstallPaths())
	case "serve":
		err = serve()
	case "workloads":
		err = document(v1.KindWorkloadsDesired, os.Args[2])
	case "proxy":
		err = document(v1.KindProxyConfig, os.Args[2])
	case "net":
		err = document(v1.KindNetConfig, os.Args[2])
	case "sealing-key":
		var id *identity.Identity
		id, _, err = identity.LoadOrCreate(os.Args[2])
		if err == nil {
			fmt.Println(id.SealingKey())
		}
	case "install-proxy":
		err = installProxy(ctx, os.Args[2:])
	case "uninstall-proxy":
		err = proxy.Uninstall(ctx, hostpolicy.SystemHost(), proxy.SystemPaths())
	case "get":
		err = get(os.Args[2])
	case "seal":
		err = seal(os.Args[2], os.Args[3])
	case "forward":
		err = forwardStream(os.Args[2], os.Args[3], os.Args[4])
	case "exec":
		var code int
		code, err = execStream(os.Args[2], os.Args[3], os.Args[4:])
		if err == nil {
			os.Exit(code)
		}
	default:
		err = fmt.Errorf("unknown command %q", os.Args[1])
	}
	if err != nil {
		fail(err)
	}
}

func fail(err error) {
	fmt.Fprintln(os.Stderr, err)
	os.Exit(1)
}

func writeIdentity(directory string) error {
	if _, _, err := identity.LoadOrCreate(directory); err != nil {
		return err
	}
	return identity.SaveServer(directory, identity.Server{ServerID: serverID, ComputeID: computeID,
		AgentsURL: "http://" + publicAddr, EnrolledAt: time.Now().UTC()})
}

type api struct {
	mu       sync.Mutex
	revision int
	items    []v1.Work
	results  []v1.Result
	sessions int
	runtime  runtimeCursor
}

// runtimeCursor is report.runtime's API side in memory, as runtime-report.service.ts keeps it in PostgreSQL: events
// apply only when they follow the stored sequence of the stored epoch, a gap or another epoch answers 409, a snapshot
// replaces the cursor, a heartbeat whose digest differs at the stored sequence asks for a snapshot. Conflict makes
// the next events or heartbeat answer 409 once, as a control plane that lost its cursor would.
type runtimeCursor struct {
	Epoch     string           `json:"epoch"`
	Sequence  int64            `json:"sequence"`
	Digest    string           `json:"digest"`
	Conflict  bool             `json:"conflict"`
	Reports   []receivedReport `json:"reports"`
	Applied   []appliedEvent   `json:"applied"`
	Snapshots int              `json:"snapshots"`
	Conflicts int              `json:"conflicts"`
}

type receivedReport struct {
	Kind       string    `json:"kind"`
	Epoch      string    `json:"epoch"`
	Sequence   int64     `json:"sequence"`
	Events     int       `json:"events"`
	Containers int       `json:"containers"`
	Status     int       `json:"status"`
	At         time.Time `json:"at"`
}

type appliedEvent struct {
	Epoch    string    `json:"epoch"`
	Sequence int64     `json:"sequence"`
	Replica  string    `json:"replica"`
	Phase    *string   `json:"phase"`
	Ready    bool      `json:"ready"`
	At       time.Time `json:"at"`
}

// take applies a report and answers its status and answer.
func (c *runtimeCursor) take(report v1.RuntimeReport) (int, any) {
	conflict := func(reason string) (int, any) {
		c.Conflicts++
		return http.StatusConflict, v1.ErrorAnswer{Error: reason}
	}
	switch {
	case report.Kind == v1.RuntimeReportSnapshot:
		c.Snapshots++
		c.Epoch, c.Sequence, c.Digest = report.Epoch, report.Sequence, report.Digest
	case c.Conflict:
		c.Conflict = false
		return conflict("the drill forgot the cursor")
	case report.Epoch != c.Epoch:
		return conflict("another epoch")
	case report.Kind == v1.RuntimeReportHeartbeat:
		if report.Sequence < c.Sequence {
			return conflict("a heartbeat before the stored sequence")
		}
		return http.StatusOK, v1.RuntimeRecorded{Sequence: c.Sequence,
			Snapshot: report.Sequence == c.Sequence && report.Digest != c.Digest}
	case len(report.Events) == 0 || report.Events[0].Sequence > c.Sequence+1:
		return conflict("a gap")
	default:
		for _, event := range report.Events {
			if event.Sequence <= c.Sequence {
				continue
			}
			applied := appliedEvent{Epoch: report.Epoch, Sequence: event.Sequence, Replica: event.Replica, At: event.At}
			if event.Container != nil {
				applied.Phase, applied.Ready = &event.Container.Phase, event.Container.Ready
			}
			c.Applied = append(c.Applied, applied)
			c.Sequence = event.Sequence
		}
		c.Digest = report.Digest
	}
	return http.StatusOK, v1.RuntimeRecorded{Sequence: c.Sequence}
}

func serve() error {
	state := &api{}
	gw, err := gateway.New(gateway.Config{AppUpstreamURL: "http://" + apiAddr, GatewayKey: gatewayKey,
		InstanceURL: "http://" + internal, AgentsHost: "agents.drill.test"})
	if err != nil {
		return err
	}
	go gw.Run(context.Background())
	errs := make(chan error, 4)
	for address, handler := range map[string]http.Handler{publicAddr: gw.PublicHandler(), internal: gw.InternalHandler(),
		apiAddr: state.apiHandler(), adminAddr: state.adminHandler()} {
		server := &http.Server{Addr: address, Handler: handler, ReadHeaderTimeout: 5 * time.Second}
		go func() { errs <- server.ListenAndServe() }()
	}
	slog.Info("runtime drill control plane", "agents", publicAddr, "admin", adminAddr)
	return <-errs
}

func writeJSON(response http.ResponseWriter, status int, body any) {
	response.Header().Set("Content-Type", "application/json")
	response.WriteHeader(status)
	_ = json.NewEncoder(response).Encode(body)
}

func (a *api) apiHandler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("POST /internal/agent/v1/sessions", a.openSession)
	mux.HandleFunc("POST /internal/agent/v1/sessions/report", func(response http.ResponseWriter, _ *http.Request) {
		writeJSON(response, http.StatusOK, map[string][]string{"closed": {}})
	})
	mux.HandleFunc("GET /api/agent/v1/work", func(response http.ResponseWriter, _ *http.Request) {
		a.mu.Lock()
		defer a.mu.Unlock()
		writeJSON(response, http.StatusOK, v1.WorkList{Work: a.pending()})
	})
	mux.HandleFunc("POST /api/agent/v1/results", func(response http.ResponseWriter, request *http.Request) {
		var result v1.Result
		if err := json.NewDecoder(request.Body).Decode(&result); err != nil {
			writeJSON(response, http.StatusBadRequest, v1.ErrorAnswer{Error: err.Error()})
			return
		}
		a.mu.Lock()
		a.results = append(a.results, result)
		a.mu.Unlock()
		slog.Info("result", "workId", result.WorkID, "state", result.State, "output", result.Output, "error", result.Error)
		writeJSON(response, http.StatusOK, v1.Recorded{Status: "recorded"})
	})
	mux.HandleFunc("POST /api/agent/v1/reports/runtime", func(response http.ResponseWriter, request *http.Request) {
		body, _ := io.ReadAll(request.Body)
		var report v1.RuntimeReport
		if err := v1.Decode(body, &report); err != nil {
			writeJSON(response, http.StatusBadRequest, v1.ErrorAnswer{Error: err.Error()})
			return
		}
		a.mu.Lock()
		status, answer := a.runtime.take(report)
		a.runtime.Reports = append(a.runtime.Reports, receivedReport{Kind: report.Kind, Epoch: report.Epoch,
			Sequence: report.Sequence, Events: len(report.Events), Containers: len(report.Containers), Status: status,
			At: time.Now().UTC()})
		a.mu.Unlock()
		slog.Info("runtime report", "kind", report.Kind, "sequence", report.Sequence, "events", len(report.Events),
			"status", status)
		writeJSON(response, status, answer)
	})
	mux.HandleFunc("GET /api/agent/v1/artifacts/{id}", func(response http.ResponseWriter, request *http.Request) {
		hash, ok := strings.CutPrefix(request.PathValue("id"), "sealed.")
		data, err := os.ReadFile(filepath.Join(sealedDirectory, filepath.Base(hash)+".age"))
		if !ok || err != nil {
			writeJSON(response, http.StatusNotFound, v1.ErrorAnswer{Error: "Not found."})
			return
		}
		slog.Info("artifact", "id", request.PathValue("id"), "bytes", len(data))
		response.Header().Set("Content-Type", "application/octet-stream")
		_, _ = response.Write(data)
	})
	mux.HandleFunc("POST /api/agent/v1/reports/{kind}", func(response http.ResponseWriter, _ *http.Request) {
		writeJSON(response, http.StatusOK, v1.Recorded{Status: "recorded"})
	})
	// The releases' files, as the API serves them from the releases it registered.
	mux.Handle("GET /api/agent/v1/releases/", http.StripPrefix("/api/agent/v1/releases/", http.FileServer(http.Dir(releases))))
	return mux
}

func (a *api) pending() []v1.Work {
	work := []v1.Work{}
	for _, item := range a.items {
		final := false
		for _, result := range a.results {
			final = final || result.WorkID == item.ID && result.State != v1.ResultRunning
		}
		if !final {
			work = append(work, item)
		}
	}
	return work
}

func (a *api) openSession(response http.ResponseWriter, request *http.Request) {
	var open struct {
		SessionID string `json:"sessionId"`
		Hello     string `json:"hello"`
	}
	if err := json.NewDecoder(request.Body).Decode(&open); err != nil {
		writeJSON(response, http.StatusBadRequest, v1.ErrorAnswer{Error: err.Error()})
		return
	}
	var hello v1.Hello
	raw, _ := base64.RawURLEncoding.DecodeString(open.Hello)
	_ = json.Unmarshal(raw, &hello)
	a.mu.Lock()
	a.sessions++
	a.mu.Unlock()
	slog.Info("session", "version", hello.Agent.Version, "capabilities", hello.Capabilities)
	writeJSON(response, http.StatusOK, map[string]any{"replaced": []string{},
		"welcome": v1.Welcome{Protocol: 1, SessionID: open.SessionID}})
}

func (a *api) adminHandler() http.Handler {
	mux := http.NewServeMux()
	// POST /documents/{kind}: the body is a document's payload, sent as the next revision through the session.
	mux.HandleFunc("POST /documents/{kind}", func(response http.ResponseWriter, request *http.Request) {
		kind := v1.Kind(request.PathValue("kind"))
		if kind != v1.KindWorkloadsDesired && kind != v1.KindProxyConfig && kind != v1.KindNetConfig {
			writeJSON(response, http.StatusBadRequest, map[string]string{"error": "not a document this drill sends"})
			return
		}
		payload, err := io.ReadAll(request.Body)
		if err != nil {
			writeJSON(response, http.StatusBadRequest, map[string]string{"error": err.Error()})
			return
		}
		a.mu.Lock()
		a.revision++
		revision := strconv.Itoa(a.revision)
		item := v1.Work{ID: uuid(), Kind: kind, Revision: &revision, Payload: payload,
			Deadline: time.Now().Add(time.Hour).UTC().Truncate(time.Second)}
		a.items = append(a.items, item)
		a.mu.Unlock()
		writeJSON(response, http.StatusOK, map[string]any{"id": item.ID, "revision": revision,
			"delivered": deliver(item)})
	})
	// GET /runtime: the cursor, every report.runtime received and every event applied. POST /runtime/conflict: the
	// next events or heartbeat answers 409.
	mux.HandleFunc("GET /runtime", func(response http.ResponseWriter, _ *http.Request) {
		a.mu.Lock()
		defer a.mu.Unlock()
		writeJSON(response, http.StatusOK, a.runtime)
	})
	mux.HandleFunc("POST /runtime/conflict", func(response http.ResponseWriter, _ *http.Request) {
		a.mu.Lock()
		defer a.mu.Unlock()
		a.runtime.Conflict = true
		writeJSON(response, http.StatusOK, map[string]bool{"conflict": true})
	})
	// POST /bundle: the body is a bundle.apply payload, sent through the session.
	mux.HandleFunc("POST /bundle", func(response http.ResponseWriter, request *http.Request) {
		payload, err := io.ReadAll(request.Body)
		if err != nil {
			writeJSON(response, http.StatusBadRequest, map[string]string{"error": err.Error()})
			return
		}
		a.mu.Lock()
		revision := strconv.Itoa(len(a.items) + 1)
		item := v1.Work{ID: uuid(), Kind: v1.KindBundleApply, Revision: &revision, Payload: payload,
			Deadline: time.Now().Add(time.Hour).UTC().Truncate(time.Second)}
		a.items = append(a.items, item)
		a.mu.Unlock()
		writeJSON(response, http.StatusOK, map[string]any{"id": item.ID, "delivered": deliver(item)})
	})
	mux.HandleFunc("GET /state", func(response http.ResponseWriter, _ *http.Request) {
		a.mu.Lock()
		defer a.mu.Unlock()
		writeJSON(response, http.StatusOK, map[string]any{"results": a.results, "sessions": a.sessions})
	})
	return mux
}

// sealedDirectory is where seal keeps the sealed bundles the stand-in serves.
const sealedDirectory = "/root/dr-runtime/sealed"

// seal seals a bundle to the identity's key, as the control plane's sealed-artifact service does, and prints its hash.
func seal(identityDirectory, file string) error {
	plain, err := os.ReadFile(file)
	if err != nil {
		return err
	}
	var bundle v1.SealedBundle
	if err := v1.Decode(plain, &bundle); err != nil {
		return err
	}
	id, _, err := identity.LoadOrCreate(identityDirectory)
	if err != nil {
		return err
	}
	recipient, err := age.ParseX25519Recipient(id.SealingKey())
	if err != nil {
		return err
	}
	var sealed bytes.Buffer
	writer, err := age.Encrypt(&sealed, recipient)
	if err == nil {
		_, err = writer.Write(plain)
	}
	if err == nil {
		err = writer.Close()
	}
	if err != nil {
		return err
	}
	sum := sha256.Sum256(sealed.Bytes())
	hash := hex.EncodeToString(sum[:])
	if err := os.MkdirAll(sealedDirectory, 0o700); err != nil {
		return err
	}
	if err := os.WriteFile(filepath.Join(sealedDirectory, hash+".age"), sealed.Bytes(), 0o600); err != nil {
		return err
	}
	fmt.Println(hash)
	return nil
}

func uuid() string {
	id := make([]byte, 16)
	_, _ = rand.Read(id)
	id[6], id[8] = id[6]&0x0f|0x40, id[8]&0x3f|0x80
	h := hex.EncodeToString(id)
	return h[0:8] + "-" + h[8:12] + "-" + h[12:16] + "-" + h[16:20] + "-" + h[20:]
}

func internalRequest(method, path string, body io.Reader) (*http.Request, error) {
	request, err := http.NewRequest(method, "http://"+internal+"/server/"+serverID+"/agent/"+path, body)
	if err == nil {
		request.Header.Set("Authorization", "Bearer "+gatewayKey)
	}
	return request, err
}

// deliver sends the item through the Server's session, as the worker does.
func deliver(item v1.Work) string {
	body, err := v1.Encode(item)
	if err != nil {
		return err.Error()
	}
	request, err := internalRequest(http.MethodPost, "v1/work", bytes.NewReader(body))
	if err != nil {
		return err.Error()
	}
	request.Header.Set("Content-Type", "application/json")
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		return err.Error()
	}
	defer response.Body.Close()
	answer, _ := io.ReadAll(response.Body)
	return response.Status + " " + string(answer)
}

// installProxy puts fastploy-proxy from the binary given, if one is, where the Server bundle would, then runs install
// step 10's code, which starts it; without one, the Agent installs it from the Server bundle it keeps.
func installProxy(ctx context.Context, binary []string) error {
	host, paths := hostpolicy.SystemHost(), proxy.SystemPaths()
	if len(binary) > 0 {
		data, err := os.ReadFile(binary[0])
		if err != nil {
			return err
		}
		if err := host.WriteFile(paths.Binary, data, 0o755); err != nil {
			return err
		}
	}
	return proxy.InstallUnit(ctx, host, paths)
}

func document(kind v1.Kind, file string) error {
	payload, err := os.ReadFile(file)
	if err != nil {
		return err
	}
	response, err := http.Post("http://"+adminAddr+"/documents/"+string(kind), "application/json",
		bytes.NewReader(payload))
	if err != nil {
		return err
	}
	defer response.Body.Close()
	_, err = io.Copy(os.Stdout, response.Body)
	return err
}

func get(path string) error {
	request, err := internalRequest(http.MethodGet, path, nil)
	if err != nil {
		return err
	}
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(response.Body)
		return fmt.Errorf("%s: %s", response.Status, body)
	}
	_, err = io.Copy(os.Stdout, response.Body)
	return err
}

// releases is where the stand-in keeps the releases it serves, one directory per version.
const releases = "/root/dr-runtime/releases"

// keyFile is the release key the drill signs with; the Agent is built to trust its public half.
const keyFile = "/root/dr-runtime/release.key"

func writeKey(file string) error {
	public, private, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return err
	}
	if err := os.WriteFile(file, private.Seed(), 0o600); err != nil {
		return err
	}
	fmt.Println(base64.StdEncoding.EncodeToString(public))
	return nil
}

// pinned is a binary of the bundle by its SHA-256 and size.
func pinned(data []byte) bundle.Binary {
	sum := sha256.Sum256(data)
	return bundle.Binary{SHA256: hex.EncodeToString(sum[:]), Size: int64(len(data))}
}

// sendBundle writes release version, whose bundle ships the programs in directory for amd64 (arm64 is pinned to a
// stand-in no Server here downloads), signs it, and sends it as bundle.apply.
func sendBundle(version, issued, directory string) error {
	issuedAt, err := time.Parse(time.RFC3339, issued)
	if err != nil {
		return err
	}
	seed, err := os.ReadFile(keyFile)
	if err != nil {
		return err
	}
	target := filepath.Join(releases, version)
	if err := os.MkdirAll(target, 0o700); err != nil {
		return err
	}
	ship := func(name, componentVersion string) (bundle.Component, error) {
		data, err := os.ReadFile(filepath.Join(directory, name))
		if err != nil {
			return bundle.Component{}, err
		}
		if err := os.WriteFile(filepath.Join(target, name+"-linux-amd64"), data, 0o600); err != nil {
			return bundle.Component{}, err
		}
		return bundle.Component{Version: componentVersion, Binaries: map[string]bundle.Binary{
			"amd64": pinned(data), "arm64": pinned([]byte(name + " arm64"))}}, nil
	}
	server := bundle.Bundle{Schema: bundle.Schema, Version: "0.1.0", IssuedAt: issuedAt,
		ExpiresAt: issuedAt.Add(bundle.Validity), Agent: bundle.Component{Version: "0.1.0",
			Binaries: map[string]bundle.Binary{"amd64": pinned([]byte("agent")), "arm64": pinned([]byte("agent"))}}}
	for _, part := range []struct {
		component *bundle.Component
		name      string
	}{{&server.Runtime.Containerd, "containerd"}, {&server.Runtime.Shim, "containerd-shim-runc-v2"},
		{&server.Runtime.Runc, "runc"}, {&server.Runtime.Proxy, "fastploy-proxy"},
		{&server.Runtime.Init, "fastploy-init"}} {
		if *part.component, err = ship(part.name, "v2.4.3"); err != nil {
			return err
		}
	}
	server.Runtime.Runc.Version, server.Runtime.Proxy.Version, server.Runtime.Init.Version = "v1.6.0", "0.1.0", "0.1.0"
	raw, err := json.Marshal(server)
	if err != nil {
		return err
	}
	digest := sha256.Sum256(raw)
	manifest, err := json.Marshal(release.Manifest{Version: version, Artifacts: map[string]release.Artifact{},
		Bundle: &release.BundlePin{Version: server.Version, SHA256: hex.EncodeToString(digest[:])}})
	if err != nil {
		return err
	}
	if err := os.WriteFile(filepath.Join(target, "bundle.json"), raw, 0o600); err != nil {
		return err
	}
	payload, err := v1.Encode(v1.BundleApply{Version: server.Version, Release: base64.StdEncoding.EncodeToString(manifest),
		ReleaseSignature: base64.StdEncoding.EncodeToString(ed25519.Sign(ed25519.NewKeyFromSeed(seed), manifest))})
	if err != nil {
		return err
	}
	response, err := http.Post("http://"+adminAddr+"/bundle", "application/json", bytes.NewReader(payload))
	if err != nil {
		return err
	}
	defer response.Body.Close()
	_, err = io.Copy(os.Stdout, response.Body)
	return err
}

// installRuntime is install step 8's Apply on this Server: the Server bundle the Agent keeps, checked as usable, and
// its programs put in place as fastploy-containerd.service.
func installRuntime(ctx context.Context) error {
	source, kept, err := bundle.SystemStore().Source(goruntime.GOARCH)
	if err != nil {
		return err
	}
	if err := kept.Usable(time.Now(), true); err != nil {
		return err
	}
	return runtime.Install(ctx, hostpolicy.SystemHost(), runtime.SystemInstallPaths(), source)
}

func forwardStream(replica, environment, port string) error {
	header := http.Header{"Authorization": {"Bearer " + gatewayKey}}
	url := "ws://" + internal + "/server/" + serverID + "/agent/v1/runtime/containers/" + replica +
		"/forward?environment=" + environment + "&port=" + port
	conn, response, err := websocket.DefaultDialer.Dial(url, header)
	if err != nil {
		if response != nil {
			return fmt.Errorf("%s: %w", response.Status, err)
		}
		return err
	}
	defer conn.Close()
	input, _ := io.ReadAll(os.Stdin)
	if err := conn.WriteMessage(websocket.BinaryMessage, input); err != nil {
		return err
	}
	for {
		_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
		_, data, err := conn.ReadMessage()
		if err != nil {
			return nil
		}
		_, _ = os.Stdout.Write(data)
	}
}

func execStream(replica, environment string, command []string) (int, error) {
	header := http.Header{"Authorization": {"Bearer " + gatewayKey}}
	url := "ws://" + internal + "/server/" + serverID + "/agent/v1/runtime/containers/" + replica + "/exec"
	conn, _, err := websocket.DefaultDialer.Dial(url, header)
	if err != nil {
		return 0, err
	}
	defer conn.Close()
	request, _ := v1.Encode(v1.ExecRequest{Environment: environment, Command: command, Stdin: true})
	if err := conn.WriteMessage(websocket.TextMessage, request); err != nil {
		return 0, err
	}
	input, _ := io.ReadAll(os.Stdin)
	if len(input) > 0 {
		_ = conn.WriteMessage(websocket.BinaryMessage, append([]byte{v1.ExecStdin}, input...))
	}
	_ = conn.WriteMessage(websocket.BinaryMessage, []byte{v1.ExecCloseStdin})
	for {
		_, data, err := conn.ReadMessage()
		if err != nil {
			return 0, fmt.Errorf("the stream ended without an exit: %w", err)
		}
		switch data[0] {
		case v1.ExecStdout:
			_, _ = os.Stdout.Write(data[1:])
		case v1.ExecStderr:
			_, _ = os.Stderr.Write(data[1:])
		case v1.ExecExitFrame:
			var exit v1.ExecExit
			if err := json.Unmarshal(data[1:], &exit); err != nil {
				return 0, err
			}
			if exit.Error != nil {
				return 0, fmt.Errorf("exec: %s", *exit.Error)
			}
			if exit.OOMKilled {
				fmt.Fprintln(os.Stderr, "oomKilled")
			}
			return exit.Code, nil
		}
	}
}
