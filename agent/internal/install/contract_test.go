package install

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"testing"

	"github.com/fastploy/fastploy/agent/internal/identity"
	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

// TestContract tests run the installer's own reporting and enrollment against the control plane's real handlers and
// PostgreSQL: src/__tests__/integration/app/api/agent-protocol-v1.integration.spec.ts serves them, builds this
// package's tests and runs each with FASTPLOY_CONTRACT_URL set; elsewhere they skip. Its /__contract/<step> endpoints
// arrange and read the control plane's state.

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
	if err := json.Unmarshal(answer, result); err != nil {
		t.Fatalf("contract step %s answered %s: %v", step, answer, err)
	}
}

// The preflight is reported with the setup code, the enrollment spends it, and every report after is signed: the
// control plane keeps them all on one installation and refuses the code from then on.
func TestContractProgressBeforeAndAfterEnrollment(t *testing.T) {
	// The contract server serves the API's mount, which the gateway prefixes on agents.<platform domain>.
	url := contractURL(t) + "/api/agent"
	var compute struct {
		SetupCode  string `json:"setupCode"`
		AgentsHost string `json:"agentsHost"`
	}
	arrange(t, "v1/compute", map[string]any{}, &compute)
	bed := newTestBed(t)
	config := bed.config
	config.AgentsURL, config.SignedHost, config.SetupCode = url, compute.AgentsHost, compute.SetupCode
	client, err := identity.NewClient(url, compute.AgentsHost)
	if err != nil {
		t.Fatal(err)
	}
	reporter := &progressReporter{out: bed.out, client: client, code: compute.SetupCode}
	run := &installation{Config: config, reporter: reporter}
	if err := Install(ctx, run.steps()[:2], reporter); err != nil {
		t.Fatalf("%v\n%s", err, bed.out)
	}
	if bytes.Contains(bed.out.Bytes(), []byte("not shown in Fastploy")) {
		t.Fatalf("a report was refused:\n%s", bed.out)
	}
	// After enrollment the code is spent: a report with it is refused, a signed one is taken.
	reporter.Report(ctx, Step{Number: 4, Name: v1.StepSession}, v1.Progress{Step: v1.StepSession, State: v1.ProgressRunning})
	var refused *identity.RefusedError
	err = (&progressReporter{client: client, code: compute.SetupCode}).send(ctx,
		v1.Progress{Step: v1.StepPreflight, State: v1.ProgressRunning})
	if !errors.As(err, &refused) || refused.Status != http.StatusForbidden {
		t.Fatalf("a spent setup code reported: %v", err)
	}

	server, err := identity.LoadServer(config.Paths.Identity)
	if err != nil {
		t.Fatal(err)
	}
	var installation struct {
		ServerID *string `json:"serverId"`
		Steps    []struct {
			Step   string  `json:"step"`
			State  string  `json:"state"`
			Detail *string `json:"detail"`
		} `json:"steps"`
	}
	arrange(t, "v1/installation", map[string]string{"setupCode": compute.SetupCode}, &installation)
	if installation.ServerID == nil || *installation.ServerID != server.ServerID {
		t.Fatalf("installation %+v", installation)
	}
	got := map[string]string{}
	for _, step := range installation.Steps {
		got[step.Step] = step.State
	}
	want := map[string]string{v1.StepPreflight: v1.ProgressSucceeded, v1.StepEnroll: v1.ProgressSucceeded,
		v1.StepSession: v1.ProgressRunning}
	if len(got) != len(want) || got[v1.StepPreflight] != want[v1.StepPreflight] ||
		got[v1.StepEnroll] != want[v1.StepEnroll] || got[v1.StepSession] != want[v1.StepSession] {
		t.Fatalf("steps %v, want %v", got, want)
	}
}

// An enrollment the control plane committed but whose answer never arrived leaves the keys without server.json. The
// setup code is spent, so install.sh gets no release (404) and runs the Agent already installed, whose install enrolls
// the same keys with the same code again and gets the same Server.
func TestContractALostEnrollmentAnswerIsRetriedWithTheSpentCode(t *testing.T) {
	url := contractURL(t) + "/api/agent"
	var compute struct {
		SetupCode  string `json:"setupCode"`
		AgentsHost string `json:"agentsHost"`
	}
	arrange(t, "v1/compute", map[string]any{}, &compute)
	bed := newTestBed(t)
	config := bed.config
	config.AgentsURL, config.SignedHost, config.SetupCode = url, compute.AgentsHost, compute.SetupCode
	client, err := identity.NewClient(url, compute.AgentsHost)
	if err != nil {
		t.Fatal(err)
	}
	enroll := func() identity.Server {
		t.Helper()
		reporter := &progressReporter{out: bed.out, client: client, code: compute.SetupCode}
		run := &installation{Config: config, reporter: reporter}
		if err := Install(ctx, run.steps()[:2], reporter); err != nil {
			t.Fatalf("%v\n%s", err, bed.out)
		}
		server, err := identity.LoadServer(config.Paths.Identity)
		if err != nil {
			t.Fatal(err)
		}
		return server
	}
	first := enroll()
	if err := os.Remove(filepath.Join(config.Paths.Identity, "server.json")); err != nil {
		t.Fatal(err)
	}

	request, err := http.NewRequestWithContext(ctx, http.MethodGet, url+"/v1/install/release.json", nil)
	if err != nil {
		t.Fatal(err)
	}
	request.Header.Set("Authorization", "Bearer "+compute.SetupCode)
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	response.Body.Close()
	if response.StatusCode != http.StatusNotFound {
		t.Fatalf("the release for a spent setup code: %s", response.Status)
	}

	if again := enroll(); again.ServerID != first.ServerID || again.ComputeID != first.ComputeID {
		t.Fatalf("enrolled again as %+v, first as %+v", again, first)
	}
}
