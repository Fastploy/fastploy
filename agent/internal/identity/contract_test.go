package identity

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"testing"
	"time"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

// The TestContract tests drive this package's enrollment and signed requests against the control plane's real
// protocol 1 handlers and PostgreSQL. src/__tests__/integration/app/api/agent-protocol-v1.integration.spec.ts serves
// them, builds this package's tests and runs each one with FASTPLOY_CONTRACT_URL set; elsewhere they skip. Its
// /__contract/<step> endpoints arrange and read the control plane's state, as an operator's action would.

func contractURL(t *testing.T) string {
	t.Helper()
	url := os.Getenv("FASTPLOY_CONTRACT_URL")
	if url == "" {
		t.Skip("runs from the control plane's agent-protocol-v1.integration.spec.ts")
	}
	return url
}

func arrange(t *testing.T, step string, input, result any) {
	t.Helper()
	body, err := json.Marshal(input)
	if err != nil {
		t.Fatal(err)
	}
	response, err := http.Post(contractURL(t)+"/__contract/"+step, "application/json", bytes.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	answer, _ := io.ReadAll(response.Body)
	if response.StatusCode != http.StatusOK {
		t.Fatalf("contract step %s failed with %s: %s", step, response.Status, answer)
	}
	if result != nil {
		if err := json.Unmarshal(answer, result); err != nil {
			t.Fatalf("contract step %s answered %s: %v", step, answer, err)
		}
	}
}

type contractCompute struct {
	ComputeID string `json:"computeId"`
	SetupCode string `json:"setupCode"`
	// AgentsHost is the host the control plane binds signed requests to, agents.<platform domain>. In production
	// the Agent takes it from its agents URL (RequestHost); here that URL is a loopback address.
	AgentsHost string `json:"agentsHost"`
}

func fixtureFacts(t *testing.T) v1.Facts {
	t.Helper()
	data, err := os.ReadFile("../../protocol/v1/testdata/enroll.request.json")
	if err != nil {
		t.Fatal(err)
	}
	var request v1.EnrollRequest
	if err := v1.Decode(data, &request); err != nil {
		t.Fatal(err)
	}
	return request.Facts
}

// contractClient reaches the contract server on loopback, with signed requests bound to agents.<platform domain>,
// as a development Agent is configured.
func contractClient(t *testing.T, compute contractCompute) *Client {
	t.Helper()
	client, err := NewClient(contractURL(t)+"/api/agent", compute.AgentsHost)
	if err != nil {
		t.Fatal(err)
	}
	return client
}

// enrolled is a Server this test enrolled through the real handler, with its keys on disk.
func enrolled(t *testing.T) (*Identity, v1.EnrollAnswer, contractCompute) {
	t.Helper()
	var compute contractCompute
	arrange(t, "v1/compute", nil, &compute)
	id, created, err := LoadOrCreate(filepath.Join(t.TempDir(), "identity"))
	if err != nil || !created {
		t.Fatalf("created %v: %v", created, err)
	}
	answer, err := contractClient(t, compute).Enroll(context.Background(), id, compute.SetupCode, fixtureFacts(t))
	if err != nil {
		t.Fatal(err)
	}
	return id, answer, compute
}

func TestContractEnrollment(t *testing.T) {
	id, answer, compute := enrolled(t)
	// The first Server takes the first address of the Compute's mesh /24, which enrollment chose inside 10.192.0.0/10.
	if answer.MeshAddress == nil || !regexp.MustCompile(`^10\.(19[2-9]|2[0-5][0-9])\.[0-9]{1,3}\.1/24$`).MatchString(*answer.MeshAddress) {
		t.Fatalf("mesh address %v", answer.MeshAddress)
	}
	want := v1.EnrollAnswer{ServerID: answer.ServerID, ComputeID: compute.ComputeID, Name: "home-vm-2",
		MeshAddress: answer.MeshAddress}
	if !reflect.DeepEqual(answer, want) {
		t.Fatalf("answer %+v, want %+v", answer, want)
	}

	var stored struct {
		IdentityPublicKey string `json:"identityPublicKey"`
		SealingPublicKey  string `json:"sealingPublicKey"`
		Generation        int    `json:"generation"`
	}
	arrange(t, "v1/server", map[string]string{"serverId": answer.ServerID}, &stored)
	if stored.IdentityPublicKey != id.IdentityKey() || stored.SealingPublicKey != id.SealingKey() || stored.Generation != 2 {
		t.Fatalf("stored %+v for %s", stored, id)
	}

	// A lost answer is asked for again with the same key and code, and is the same.
	again, err := contractClient(t, compute).Enroll(context.Background(), id, compute.SetupCode, fixtureFacts(t))
	if err != nil || !reflect.DeepEqual(again, answer) {
		t.Fatalf("retry answered %+v, %v", again, err)
	}

	// The setup code is spent: another key is refused with the control plane's reason.
	other, _ := Generate()
	_, err = contractClient(t, compute).Enroll(context.Background(), other, compute.SetupCode, fixtureFacts(t))
	var refused *RefusedError
	if !errors.As(err, &refused) || refused.Status != http.StatusForbidden ||
		refused.Reason != "The setup code is invalid, expired or already used." {
		t.Fatalf("another key got %v", err)
	}

	directory := t.TempDir()
	record := Server{ServerID: answer.ServerID, ComputeID: answer.ComputeID, AgentsURL: contractURL(t) + "/api/agent",
		EnrolledAt: time.Now().UTC().Truncate(time.Second)}
	if err := SaveServer(directory, record); err != nil {
		t.Fatal(err)
	}
	if loaded, err := LoadServer(directory); err != nil || loaded != record {
		t.Fatalf("loaded %+v, %v", loaded, err)
	}
}

type authenticated struct {
	Accepted bool   `json:"accepted"`
	ServerID string `json:"serverId"`
	Refused  string `json:"refused"`
}

func authenticate(t *testing.T, header, path string, body []byte) authenticated {
	t.Helper()
	var result authenticated
	arrange(t, "v1/authenticate", map[string]string{"authorization": header, "method": http.MethodPost,
		"path": path, "body": string(body)}, &result)
	return result
}

func TestContractSignedRequests(t *testing.T) {
	id, answer, compute := enrolled(t)
	body := []byte(`{"step":"preflight","state":"RUNNING","detail":null}`)
	host := compute.AgentsHost
	signFor := func(signer *Identity, host, target string, at time.Time) string {
		header, err := signer.SignRequest(SignedRequest{Host: host, ServerID: answer.ServerID, Method: http.MethodPost,
			Target: target, Body: body}, at)
		if err != nil {
			t.Fatal(err)
		}
		return header
	}
	sign := func(signer *Identity, at time.Time) string {
		return signFor(signer, host, "/v1/progress?attempt=1", at)
	}

	header := sign(id, time.Now())
	if got := authenticate(t, header, "/v1/progress?attempt=1", body); !got.Accepted || got.ServerID != answer.ServerID {
		t.Fatalf("a signed request got %+v", got)
	}
	other, _ := Generate()
	for name, check := range map[string]struct {
		header, path string
		body         []byte
		want         string
	}{
		"its replay":                   {header, "/v1/progress?attempt=1", body, "replayed"},
		"one five minutes old":         {sign(id, time.Now().Add(-5*time.Minute)), "/v1/progress?attempt=1", body, "clock"},
		"one signed by another key":    {sign(other, time.Now()), "/v1/progress?attempt=1", body, "signature"},
		"one sent to another path":     {sign(id, time.Now()), "/v1/progress?attempt=2", body, "signature"},
		"one with another body":        {sign(id, time.Now()), "/v1/progress?attempt=1", []byte(`{}`), "signature"},
		"one with no signature":        {"Bearer " + answer.ServerID, "/v1/progress?attempt=1", body, "malformed"},
		"one signed for another host":  {signFor(id, "agents.elsewhere.test", "/v1/progress?attempt=1", time.Now()), "/v1/progress?attempt=1", body, "signature"},
		"one sent with dot segments":   {sign(id, time.Now()), "/v1/x/../progress?attempt=1", body, "malformed"},
		"one sent with an empty query": {signFor(id, host, "/v1/progress", time.Now()), "/v1/progress?", body, "malformed"},
	} {
		t.Run(name, func(t *testing.T) {
			if got := authenticate(t, check.header, check.path, check.body); got.Accepted || got.Refused != check.want {
				t.Fatalf("got %+v, want refused %s", got, check.want)
			}
		})
	}

	arrange(t, "v1/revoke", map[string]string{"serverId": answer.ServerID}, nil)
	if got := authenticate(t, sign(id, time.Now()), "/v1/progress?attempt=1", body); got.Refused != "revoked" {
		t.Fatalf("a revoked Server's request got %+v", got)
	}
}
