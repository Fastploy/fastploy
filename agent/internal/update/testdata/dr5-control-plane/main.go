// Command dr5-control-plane is the stand-in control plane of tools/drills/dr-5-agent-update.sh: the real gateway in
// front of a small API that serves protocol 1's work, results, release files and update confirmations without a
// database, on one bare test-bed Server's loopback. It lives under testdata, so it is no input of the Agent's version
// and never ships.
//
//	dr5-control-plane identity DIR                       an Agent identity enrolled with this control plane
//	dr5-control-plane release DIR VERSION BINARY KEY     a release of one Agent binary, signed with KEY (PKCS #8 PEM)
//	dr5-control-plane serve DIR                          the control plane, serving the releases under DIR
package main

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/fastploy/fastploy/agent/internal/gateway"
	"github.com/fastploy/fastploy/agent/internal/identity"
	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	"github.com/fastploy/fastploy/agent/internal/release"
)

const (
	serverID   = "4b7c2a10-8d3e-4f6a-9b21-5c0d7e8f9a12"
	computeID  = "6c0f9e2d-1a3b-4c5d-8e7f-9a0b1c2d3e4f"
	gatewayKey = "dr5-drill-gateway-key-0000000000000001"
	publicAddr = "127.0.0.1:3850"
	apiAddr    = "127.0.0.1:3851"
	adminAddr  = "127.0.0.1:3899"
	internal   = "127.0.0.1:3901"
)

func main() {
	if len(os.Args) < 3 {
		fail(fmt.Errorf("usage: dr5-control-plane identity DIR | release DIR VERSION BINARY KEY | serve DIR"))
	}
	var err error
	switch os.Args[1] {
	case "identity":
		err = writeIdentity(os.Args[2])
	case "release":
		if len(os.Args) != 6 {
			fail(fmt.Errorf("usage: dr5-control-plane release DIR VERSION BINARY KEY"))
		}
		err = writeRelease(os.Args[2], os.Args[3], os.Args[4], os.Args[5])
	case "serve":
		err = serve(os.Args[2])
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

func writeRelease(directory, version, binaryFile, keyFile string) error {
	binary, err := os.ReadFile(binaryFile)
	if err != nil {
		return err
	}
	keyPEM, err := os.ReadFile(keyFile)
	if err != nil {
		return err
	}
	block, _ := pem.Decode(keyPEM)
	if block == nil {
		return fmt.Errorf("%s holds no PEM key", keyFile)
	}
	parsed, err := x509.ParsePKCS8PrivateKey(block.Bytes)
	if err != nil {
		return err
	}
	key, ok := parsed.(ed25519.PrivateKey)
	if !ok {
		return fmt.Errorf("%s is not an Ed25519 key", keyFile)
	}
	sum := sha256.Sum256(binary)
	file := release.AgentFile("amd64")
	manifest, err := json.Marshal(release.Manifest{Version: version, Artifacts: map[string]release.Artifact{
		file: {Component: "compute", Architecture: "amd64", Version: version, SHA256: hex.EncodeToString(sum[:]),
			Size: int64(len(binary))}}})
	if err != nil {
		return err
	}
	target := filepath.Join(directory, version)
	if err := os.MkdirAll(target, 0o700); err != nil {
		return err
	}
	signature := base64.StdEncoding.EncodeToString(ed25519.Sign(key, manifest))
	for name, data := range map[string][]byte{"release.json": manifest, "release.json.sig": []byte(signature), file: binary} {
		if err := os.WriteFile(filepath.Join(target, name), data, 0o600); err != nil {
			return err
		}
	}
	return nil
}

// api is the control plane's state: the work items, their results, the confirmations, and the Agent versions whose
// sessions it refuses, as a session bug in a new build would.
type api struct {
	releases string
	mu       sync.Mutex
	items    []v1.Work
	results  []v1.Result
	installs []string
	sessions []string
	refuse   map[string]bool
	internal *http.Client
}

func serve(releases string) error {
	state := &api{releases: releases, refuse: map[string]bool{}, internal: &http.Client{Timeout: 10 * time.Second}}
	gw, err := gateway.New(gateway.Config{AppUpstreamURL: "http://" + apiAddr, GatewayKey: gatewayKey,
		InstanceURL: "http://" + internal, AgentsHost: "agents.drill.test"})
	if err != nil {
		return err
	}
	ctx := context.Background()
	go gw.Run(ctx)
	errs := make(chan error, 4)
	for address, handler := range map[string]http.Handler{publicAddr: gw.PublicHandler(), internal: gw.InternalHandler(),
		apiAddr: state.apiHandler(), adminAddr: state.adminHandler()} {
		server := &http.Server{Addr: address, Handler: handler, ReadHeaderTimeout: 5 * time.Second}
		go func() { errs <- server.ListenAndServe() }()
	}
	slog.Info("DR-5 control plane", "agents", publicAddr, "admin", adminAddr)
	return <-errs
}

func writeJSON(response http.ResponseWriter, status int, body any) {
	response.Header().Set("Content-Type", "application/json")
	response.WriteHeader(status)
	_ = json.NewEncoder(response).Encode(body)
}

var recorded = v1.Recorded{Status: "recorded"}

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
		writeJSON(response, http.StatusOK, recorded)
	})
	mux.HandleFunc("POST /api/agent/v1/installed", func(response http.ResponseWriter, request *http.Request) {
		var installed v1.Installed
		if err := json.NewDecoder(request.Body).Decode(&installed); err != nil {
			writeJSON(response, http.StatusBadRequest, v1.ErrorAnswer{Error: err.Error()})
			return
		}
		a.mu.Lock()
		a.installs = append(a.installs, installed.Version)
		a.mu.Unlock()
		slog.Info("installed", "version", installed.Version)
		writeJSON(response, http.StatusOK, recorded)
	})
	mux.HandleFunc("POST /api/agent/v1/reports/{kind}", func(response http.ResponseWriter, _ *http.Request) {
		writeJSON(response, http.StatusOK, recorded)
	})
	mux.HandleFunc("GET /api/agent/v1/releases/{version}/{file}", func(response http.ResponseWriter, request *http.Request) {
		http.ServeFile(response, request, filepath.Join(a.releases, filepath.Base(request.PathValue("version")),
			filepath.Base(request.PathValue("file"))))
	})
	return mux
}

// pending is every item without a final result.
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
	refused := a.refuse[hello.Agent.Version]
	if !refused {
		a.sessions = append(a.sessions, hello.Agent.Version)
	}
	a.mu.Unlock()
	if refused {
		slog.Info("session refused", "version", hello.Agent.Version)
		writeJSON(response, http.StatusServiceUnavailable, v1.ErrorAnswer{Error: "blocked by the drill"})
		return
	}
	slog.Info("session", "version", hello.Agent.Version, "capabilities", hello.Capabilities)
	writeJSON(response, http.StatusOK, map[string]any{"replaced": []string{},
		"welcome": v1.Welcome{Protocol: 1, SessionID: open.SessionID}})
}

func (a *api) adminHandler() http.Handler {
	mux := http.NewServeMux()
	// POST /update/{version}: an update work item for the release of version, sent through the session.
	mux.HandleFunc("POST /update/{version}", func(response http.ResponseWriter, request *http.Request) {
		item, err := a.updateItem(request.PathValue("version"))
		if err != nil {
			writeJSON(response, http.StatusBadRequest, map[string]string{"error": err.Error()})
			return
		}
		a.mu.Lock()
		a.items = append(a.items, item)
		a.mu.Unlock()
		writeJSON(response, http.StatusOK, map[string]any{"id": item.ID, "delivered": a.deliver(item)})
	})
	// POST /refuse/{version}: refuse the sessions of that Agent version.
	mux.HandleFunc("POST /refuse/{version}", func(response http.ResponseWriter, request *http.Request) {
		a.mu.Lock()
		a.refuse[request.PathValue("version")] = true
		a.mu.Unlock()
		writeJSON(response, http.StatusOK, map[string]bool{"refused": true})
	})
	mux.HandleFunc("GET /state", func(response http.ResponseWriter, _ *http.Request) {
		a.mu.Lock()
		defer a.mu.Unlock()
		writeJSON(response, http.StatusOK, map[string]any{"results": a.results, "installed": a.installs,
			"sessions": a.sessions})
	})
	return mux
}

func (a *api) updateItem(version string) (v1.Work, error) {
	directory := filepath.Join(a.releases, filepath.Base(version))
	manifest, err := os.ReadFile(filepath.Join(directory, "release.json"))
	if err != nil {
		return v1.Work{}, err
	}
	signature, err := os.ReadFile(filepath.Join(directory, "release.json.sig"))
	if err != nil {
		return v1.Work{}, err
	}
	var parsed release.Manifest
	if err := json.Unmarshal(manifest, &parsed); err != nil {
		return v1.Work{}, err
	}
	artifact := parsed.Artifacts[release.AgentFile("amd64")]
	payload, err := json.Marshal(v1.Update{Release: base64.StdEncoding.EncodeToString(manifest),
		ReleaseSignature: strings.TrimSpace(string(signature)), Version: artifact.Version, SHA256: artifact.SHA256,
		Size: artifact.Size})
	if err != nil {
		return v1.Work{}, err
	}
	id := make([]byte, 16)
	_, _ = rand.Read(id)
	id[6], id[8] = id[6]&0x0f|0x40, id[8]&0x3f|0x80
	hexID := hex.EncodeToString(id)
	return v1.Work{ID: hexID[0:8] + "-" + hexID[8:12] + "-" + hexID[12:16] + "-" + hexID[16:20] + "-" + hexID[20:],
		Kind: v1.KindUpdate, Payload: payload, Deadline: time.Now().Add(time.Hour).UTC().Truncate(time.Second)}, nil
}

// deliver sends the item through the Server's session, as the worker does; the Agent pulls it otherwise.
func (a *api) deliver(item v1.Work) string {
	body, err := v1.Encode(item)
	if err != nil {
		return err.Error()
	}
	request, err := http.NewRequest(http.MethodPost, "http://"+internal+"/server/"+serverID+"/agent/v1/work",
		bytes.NewReader(body))
	if err != nil {
		return err.Error()
	}
	request.Header.Set("Authorization", "Bearer "+gatewayKey)
	request.Header.Set("Content-Type", "application/json")
	response, err := a.internal.Do(request)
	if err != nil {
		return err.Error()
	}
	defer response.Body.Close()
	answer, _ := io.ReadAll(response.Body)
	return response.Status + " " + string(answer)
}
