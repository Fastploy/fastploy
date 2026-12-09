package securitywork

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/fastploy/fastploy/agent/internal/hostpolicy"
	"github.com/fastploy/fastploy/agent/internal/identity"
	"github.com/fastploy/fastploy/agent/internal/keyremoval"
	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	"github.com/fastploy/fastploy/agent/internal/work"
)

type fakePlane struct {
	reports [][]byte
	fetches []string
	ranges  v1.CountryRanges
	err     error
}

func (f *fakePlane) SendSecurityReport(_ context.Context, report []byte) error {
	f.reports = append(f.reports, report)
	return f.err
}

func (f *fakePlane) CountryRanges(_ context.Context, hash string) (v1.CountryRanges, error) {
	f.fetches = append(f.fetches, hash)
	return f.ranges, f.err
}

func fixture(t *testing.T, path string) []byte {
	t.Helper()
	data, err := os.ReadFile(filepath.Join("..", "..", path))
	if err != nil {
		t.Fatal(err)
	}
	return data
}

// decoded is the fixture of a kind's work item with its payload decoded, as the runner hands it to an executor.
func decoded(t *testing.T, kind v1.Kind) (v1.Work, any) {
	t.Helper()
	var item v1.Work
	if err := v1.Decode(fixture(t, "protocol/v1/testdata/work."+string(kind)+".json"), &item); err != nil {
		t.Fatal(err)
	}
	payload, err := item.DecodePayload()
	if err != nil {
		t.Fatal(err)
	}
	return item, payload
}

func TestDesiredAppliesTheDocumentWithTheCountryRangesOncePerHash(t *testing.T) {
	item, payload := decoded(t, v1.KindSecurityDesired)
	document := payload.(*v1.SecurityDesired)
	plane := &fakePlane{ranges: v1.CountryRanges{Hash: document.Blocking.CountryRangesHash,
		Ranges: map[string][]string{"DE": {"5.0.0.0/24"}}}}
	var applied []hostpolicy.Desired
	executors := &Executors{ControlPlane: plane, Host: Host{Apply: func(_ context.Context, desired hostpolicy.Desired) (hostpolicy.Result, error) {
		applied = append(applied, desired)
		return hostpolicy.Result{Revision: desired.Revision, SSHPasswordKept: true}, nil
	}}}
	for range 2 {
		outcome := executors.Map()[v1.KindSecurityDesired](context.Background(), item, payload)
		if outcome.State != v1.ResultSucceeded || outcome.Data != (v1.SecurityDesiredResult{SSHPasswordKept: true}) {
			t.Fatalf("outcome %+v", outcome)
		}
	}
	if len(plane.fetches) != 1 || len(applied) != 2 {
		t.Fatalf("fetched %v, applied %d", plane.fetches, len(applied))
	}
	got := applied[0]
	if got.Revision != *item.Revision || got.Lockdown != "STANDARD" || len(got.Rules) != 3 ||
		got.Rules[1] != (hostpolicy.Rule{Protocol: "tcp", PortStart: 443, PortEnd: 443, Source: "173.245.48.0/20"}) ||
		got.Blocking.CountryRanges["DE"][0] != "5.0.0.0/24" || got.Blocking.Exempt[0] != "203.0.113.10" ||
		*got.AutomaticUpdates != true {
		t.Fatalf("applied %+v", got)
	}
}

func TestDesiredFailsWithTheReasonAndWhatItKept(t *testing.T) {
	item, payload := decoded(t, v1.KindSecurityDesired)
	executors := &Executors{ControlPlane: &fakePlane{err: errors.New("offline")}}
	if outcome := executors.desired(context.Background(), item, payload); outcome.State != v1.ResultFailed ||
		!strings.Contains(outcome.Error, "address ranges could not be fetched: offline") {
		t.Fatalf("without the ranges: %+v", outcome)
	}
	executors.ControlPlane = &fakePlane{ranges: v1.CountryRanges{Hash: "other"}}
	if outcome := executors.desired(context.Background(), item, payload); outcome.State != v1.ResultFailed {
		t.Fatalf("other ranges: %+v", outcome)
	}
	payload.(*v1.SecurityDesired).Blocking = nil
	executors.Host.Apply = func(context.Context, hostpolicy.Desired) (hostpolicy.Result, error) {
		return hostpolicy.Result{Error: "nft failed", SSHPasswordKept: true}, nil
	}
	outcome := executors.desired(context.Background(), item, payload)
	if outcome.State != v1.ResultFailed || outcome.Error != "nft failed" ||
		outcome.Data != (v1.SecurityDesiredResult{SSHPasswordKept: true}) {
		t.Fatalf("a failed apply: %+v", outcome)
	}
	executors.Host.Apply = func(context.Context, hostpolicy.Desired) (hostpolicy.Result, error) {
		return hostpolicy.Result{}, errors.New("systemd-run failed")
	}
	if outcome := executors.desired(context.Background(), item, payload); outcome.Error != "systemd-run failed" {
		t.Fatalf("a unit that did not run: %+v", outcome)
	}
}

func TestKeyRemovalRemovesTheKeyOfTheItem(t *testing.T) {
	item, payload := decoded(t, v1.KindSecurityKeyRemoval)
	var asked keyremoval.Request
	executors := &Executors{Host: Host{RemoveKey: func(_ context.Context, request keyremoval.Request) (keyremoval.Result, error) {
		asked = request
		return keyremoval.Result{ID: request.ID, State: "SUCCEEDED", Removed: 2}, nil
	}}}
	outcome := executors.keyRemoval(context.Background(), item, payload)
	removal := payload.(*v1.SecurityKeyRemoval)
	if outcome.State != v1.ResultSucceeded || outcome.Data != (v1.SecurityKeyRemovalResult{Removed: 2}) ||
		asked != (keyremoval.Request{ID: item.ID, Account: removal.Account, Fingerprint: removal.Fingerprint}) {
		t.Fatalf("outcome %+v for %+v", outcome, asked)
	}
	executors.Host.RemoveKey = func(context.Context, keyremoval.Request) (keyremoval.Result, error) {
		return keyremoval.Result{State: "FAILED"}, nil
	}
	if outcome := executors.keyRemoval(context.Background(), item, payload); outcome.State != v1.ResultFailed ||
		outcome.Error != "The key could not be removed." {
		t.Fatalf("a failed removal: %+v", outcome)
	}
	executors.Host.RemoveKey = func(context.Context, keyremoval.Request) (keyremoval.Result, error) {
		return keyremoval.Result{}, errors.New("no systemd")
	}
	if outcome := executors.keyRemoval(context.Background(), item, payload); outcome.Error != "no systemd" {
		t.Fatalf("a unit that did not run: %+v", outcome)
	}
}

func TestOperationsRunUpdatesOrChooseTheBootKernel(t *testing.T) {
	item, _ := decoded(t, v1.KindSecurityOperation)
	var boots [][2]string
	executors := &Executors{Host: Host{
		RunUpdate: func(_ context.Context, action string) (string, error) {
			if action == "UPDATE_ALL" {
				return "E: locked", errors.New("exit status 100")
			}
			return "upgraded " + action, nil
		},
		PrepareBoot: func(_ context.Context, kernel, fallback string) error {
			boots = append(boots, [2]string{kernel, fallback})
			return nil
		},
	}}
	kernel := "7.0.0-44-generic"
	for _, check := range []struct {
		operation v1.SecurityOperation
		want      work.Outcome
	}{
		{v1.SecurityOperation{Action: "UPDATE_SECURITY"}, work.Outcome{State: v1.ResultSucceeded, Output: "upgraded UPDATE_SECURITY"}},
		{v1.SecurityOperation{Action: "UPDATE_ALL"}, work.Outcome{State: v1.ResultFailed, Output: "E: locked", Error: "exit status 100"}},
		{v1.SecurityOperation{Action: "SET_BOOT_KERNEL", Kernel: &kernel}, work.Outcome{State: v1.ResultSucceeded}},
		{v1.SecurityOperation{Action: "SET_BOOT_KERNEL"}, work.Outcome{State: v1.ResultFailed, Error: "SET_BOOT_KERNEL names no kernel"}},
	} {
		if got := executors.operation(context.Background(), item, &check.operation); got != check.want {
			t.Errorf("%+v: %+v", check.operation, got)
		}
	}
	if len(boots) != 1 || boots[0] != [2]string{kernel, kernel} {
		t.Fatalf("boots %v", boots)
	}
	executors.Host.PrepareBoot = func(context.Context, string, string) error { return errors.New("no GRUB") }
	if got := executors.operation(context.Background(), item, &v1.SecurityOperation{Action: "SET_BOOT_KERNEL", Kernel: &kernel}); got.Error != "no GRUB" {
		t.Fatalf("a kernel that cannot be chosen: %+v", got)
	}
}

func TestTheReportIsSentAsProtocolOnesReport(t *testing.T) {
	today := fixture(t, "internal/securitywork/testdata/collected-report.json")
	plane := &fakePlane{}
	executors := &Executors{ControlPlane: plane, Host: Host{CollectReport: func(context.Context) ([]byte, error) { return today, nil }}}
	if outcome := executors.Map()[v1.KindSecurityReport](context.Background(), v1.Work{}, nil); outcome.State != v1.ResultSucceeded {
		t.Fatalf("outcome %+v", outcome)
	}
	var sent v1.SecurityReport
	if len(plane.reports) != 1 || v1.Decode(plane.reports[0], &sent) != nil || sent.Firewall.BlockedDrops == nil {
		t.Fatalf("sent %s", plane.reports)
	}
	if _, err := ProtocolReport([]byte(`{"schemaVersion":1}`)); err == nil {
		t.Fatal("sent a report with missing parts")
	}
	if _, err := ProtocolReport([]byte(`{`)); err == nil {
		t.Fatal("sent a report that is not JSON")
	}
	executors.Host.CollectReport = func(context.Context) ([]byte, error) { return nil, errors.New("no systemd") }
	if outcome := executors.Map()[v1.KindSecurityReport](context.Background(), v1.Work{}, nil); outcome.State != v1.ResultFailed ||
		!strings.Contains(outcome.Error, "no systemd") {
		t.Fatalf("a report that could not be collected: %+v", outcome)
	}
}

// The real client signs its requests to the paths protocol 1 names and reads the country ranges strictly.
func TestTheClientSignsItsRequests(t *testing.T) {
	id, err := identity.Generate()
	if err != nil {
		t.Fatal(err)
	}
	const serverID = "4b7c2a10-8d3e-4f6a-9b21-5c0d7e8f9a12"
	ranges := fixture(t, "protocol/v1/testdata/artifact.country-ranges.json")
	var seen []string
	server := httptest.NewServer(http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		body, _ := io.ReadAll(request.Body)
		header, err := identity.ParseAuthorization(request.Header.Get("Authorization"))
		message, _ := identity.RequestMessage(identity.SignedRequest{Host: "agents.fastploy.test", ServerID: serverID,
			Method: request.Method, Target: request.URL.RequestURI(), Body: body}, header.Timestamp, header.Nonce)
		if err != nil || identity.Verify(id.IdentityKey(), message, header.Signature) != nil {
			http.Error(response, `{"error":"unsigned"}`, http.StatusUnauthorized)
			return
		}
		seen = append(seen, request.Method+" "+request.URL.Path)
		switch request.URL.Path {
		case "/v1/artifacts/country-ranges.9b8a7c6d5e4f30211f0e9d8c7b6a59483726150f1e2d3c4b5a69788796a5b4c3":
			_, _ = response.Write(ranges)
		case "/v1/reports/security":
			_, _ = response.Write([]byte(`{"status":"recorded"}`))
		default:
			http.Error(response, `{"error":"Not found."}`, http.StatusNotFound)
		}
	}))
	defer server.Close()
	agents, err := identity.NewClient(server.URL, "agents.fastploy.test")
	if err != nil {
		t.Fatal(err)
	}
	client := Client{Client: agents, Identity: id, ServerID: serverID}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	got, err := client.CountryRanges(ctx, "9b8a7c6d5e4f30211f0e9d8c7b6a59483726150f1e2d3c4b5a69788796a5b4c3")
	if err != nil || len(got.Ranges["US"]) != 3 {
		t.Fatalf("ranges %+v %v", got, err)
	}
	if _, err := client.CountryRanges(ctx, strings.Repeat("0", 64)); err == nil || !strings.Contains(err.Error(), "no longer has") {
		t.Fatalf("ranges of another hash: %v", err)
	}
	if err := client.SendSecurityReport(ctx, []byte(`{}`)); err != nil {
		t.Fatal(err)
	}
	encoded, _ := json.Marshal(seen)
	if string(encoded) != `["GET /v1/artifacts/country-ranges.9b8a7c6d5e4f30211f0e9d8c7b6a59483726150f1e2d3c4b5a69788796a5b4c3","GET /v1/artifacts/country-ranges.0000000000000000000000000000000000000000000000000000000000000000","POST /v1/reports/security"]` {
		t.Fatalf("requests %s", encoded)
	}
}
