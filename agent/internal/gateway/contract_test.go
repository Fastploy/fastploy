package gateway

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/fastploy/fastploy/agent/internal/identity"
	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

// The TestContract tests run real gateways and the Agent's session client against the control plane's real session
// handlers and PostgreSQL. src/__tests__/integration/app/api/agent-protocol-v1.integration.spec.ts serves them, builds
// this package's tests and runs each one with FASTPLOY_CONTRACT_URL set; elsewhere they skip. Its /__contract/<step>
// endpoints arrange and read the control plane's state, as an operator's action would.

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

// contractServer enrolls a Server through the real enrollment handler and starts two gateways sharing the control
// plane's gateway key.
func contractServer(t *testing.T) (testServer, *testGateway, *testGateway) {
	t.Helper()
	compute := contractComputeOf(t)
	server := compute.enroll(t, compute.SetupCode, "")
	first := startGatewayFor(t, contractURL(t), compute.GatewayKey, "127.0.0.1:0")
	second := startGatewayFor(t, contractURL(t), compute.GatewayKey, "127.0.0.1:0")
	return server, first, second
}

// contractCompute is a Compute of the control plane, with a setup code for its first Server.
type contractCompute struct {
	ComputeID  string `json:"computeId"`
	SetupCode  string `json:"setupCode"`
	AgentsHost string `json:"agentsHost"`
	GatewayKey string `json:"gatewayKey"`
}

func contractComputeOf(t *testing.T) contractCompute {
	t.Helper()
	var compute contractCompute
	arrange(t, "v1/compute", nil, &compute)
	return compute
}

// enroll enrolls a Server with setupCode through the real enrollment handler, named hostname when it is set; the control
// plane gives it its role.
func (c contractCompute) enroll(t *testing.T, setupCode, hostname string) testServer {
	t.Helper()
	id, _, err := identity.LoadOrCreate(filepath.Join(t.TempDir(), "identity"))
	if err != nil {
		t.Fatal(err)
	}
	client, err := identity.NewClient(contractURL(t)+"/api/agent", c.AgentsHost)
	if err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile("../../protocol/v1/testdata/enroll.request.json")
	if err != nil {
		t.Fatal(err)
	}
	var request v1.EnrollRequest
	if err := v1.Decode(data, &request); err != nil {
		t.Fatal(err)
	}
	if hostname != "" {
		request.Facts.Hostname = hostname
	}
	answer, err := client.Enroll(context.Background(), id, setupCode, request.Facts)
	if err != nil {
		t.Fatal(err)
	}
	return helloServer(t, answer.ServerID, id)
}

type contractSession struct {
	ID          string  `json:"id"`
	GatewayURL  string  `json:"gatewayUrl"`
	CloseReason *string `json:"closeReason"`
}

func contractSessions(t *testing.T, serverID string) []contractSession {
	t.Helper()
	var sessions []contractSession
	arrange(t, "v1/sessions", map[string]string{"serverId": serverID}, &sessions)
	return sessions
}

func TestContractSessionOpensOnceAcrossGateways(t *testing.T) {
	server, first, second := contractServer(t)

	welcome := runAgent(t, first, server, "contract").welcomed(t, first, 10*time.Second)
	if status, body := first.callAgent(t, server.ID, "/v1/wake"); status != http.StatusOK || body != "contract /v1/wake " {
		t.Fatalf("through the session: %d %q", status, body)
	}
	sessions := contractSessions(t, server.ID)
	if len(sessions) != 1 || sessions[0].ID != welcome.SessionID || sessions[0].GatewayURL != first.internalURL ||
		sessions[0].CloseReason != nil {
		t.Fatalf("sessions %+v", sessions)
	}

	// A challenge spent on the first gateway fails on the second, whose key it verifies.
	upgrade := signedUpgrade(t, first, server)
	if _, status, _ := dial(t, first, upgrade); status != http.StatusSwitchingProtocols {
		t.Fatalf("the first use: %d", status)
	}
	if _, status, body := dial(t, second, upgrade); status != http.StatusUnauthorized {
		t.Fatalf("the replay on the second gateway: %d %s", status, body)
	}
	// Another key's signature is refused by the real handler.
	impostor, err := identity.Generate()
	if err != nil {
		t.Fatal(err)
	}
	forged := signedUpgrade(t, second, server)
	forged.Set("X-Fastploy-Signature", impostor.SessionSignature(forged.Get("X-Fastploy-Challenge"), server.ID, server.hello))
	if _, status, _ := dial(t, second, forged); status != http.StatusUnauthorized {
		t.Fatalf("another key's signature: %d", status)
	}
}

func TestContractSessionNewerClosesOlder(t *testing.T) {
	server, first, second := contractServer(t)
	older, status, _ := dial(t, first, signedUpgrade(t, first, server))
	if status != http.StatusSwitchingProtocols {
		t.Fatalf("the older session: %d", status)
	}
	closed := make(chan struct{})
	go func() {
		defer close(closed)
		for {
			if _, _, err := older.ReadMessage(); err != nil {
				return
			}
		}
	}()
	newer := runAgent(t, second, server, "newer").welcomed(t, second, 10*time.Second)
	select {
	case <-closed:
	case <-time.After(3 * time.Second):
		t.Fatal("the older session stayed open on the first gateway")
	}
	sessions := contractSessions(t, server.ID)
	if len(sessions) != 2 || sessions[0].CloseReason == nil || *sessions[0].CloseReason != "replaced" ||
		sessions[1].ID != newer.SessionID || sessions[1].CloseReason != nil {
		t.Fatalf("sessions %+v", sessions)
	}
}

func TestContractRevocationClosesTheSessionWithinOneSecond(t *testing.T) {
	server, first, _ := contractServer(t)
	agent := runAgent(t, first, server, "revoked")
	agent.welcomed(t, first, 10*time.Second)

	started := time.Now()
	arrange(t, "v1/revoke", map[string]string{"serverId": server.ID}, nil)
	eventually(t, time.Second, "the revoked Server's session closes", func() bool {
		return first.sessions.current(server.ID) == nil
	})
	// Measured from the request to revoke, through the real revocation and its call to the gateway.
	took := time.Since(started)
	t.Logf("revocation closed the session %s after it was asked", took.Round(time.Millisecond))
	if took > time.Second {
		t.Fatalf("closed after %s", took)
	}
	select {
	case refusal := <-agent.refusals:
		if refusal.Refused != v1.RefusedRevoked || refusal.Protocol != (v1.ProtocolRange{Min: 1, Max: 1}) {
			t.Fatalf("refusal %+v", refusal)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("the Agent was not told it is revoked")
	}
	if sessions := contractSessions(t, server.ID); len(sessions) != 1 || sessions[0].CloseReason == nil ||
		*sessions[0].CloseReason != "revoked" {
		t.Fatalf("sessions %+v", sessions)
	}
}
