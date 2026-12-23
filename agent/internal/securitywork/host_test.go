package securitywork

import (
	"bytes"
	"context"
	"encoding/json"
	"strings"
	"testing"

	"github.com/fastploy/fastploy/agent/internal/hostpolicy"
	"github.com/fastploy/fastploy/agent/internal/hostsecurity"
	"github.com/fastploy/fastploy/agent/internal/keyremoval"
)

func TestValidateReportDeliversOnlyOneReportOfThisSchema(t *testing.T) {
	valid := `{"schemaVersion":1,"collectedAt":"2026-09-25T09:00:00Z"}`
	if output, err := validateReport([]byte(valid)); err != nil || string(output) != valid {
		t.Fatalf("valid report: %s, %v", output, err)
	}
	for name, output := range map[string]string{
		"too large":    `{"schemaVersion":1,"pad":"` + strings.Repeat("x", maxSecurityReportBytes) + `"}`,
		"not json":     `{"schemaVersion":1`,
		"other schema": `{"schemaVersion":2}`,
	} {
		if _, err := validateReport([]byte(output)); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}

func TestWriteSecurityReportWritesOneReport(t *testing.T) {
	var out bytes.Buffer
	if err := WriteSecurityReport(context.Background(), &out); err != nil {
		t.Fatal(err)
	}
	var report hostsecurity.Report
	if err := json.Unmarshal(out.Bytes(), &report); err != nil || report.SchemaVersion != hostsecurity.SchemaVersion {
		t.Fatalf("report = %+v, %v", report, err)
	}
}

func TestApplySecurityModeRefusesInvalidStateWithoutChangingTheServer(t *testing.T) {
	untouched := func(context.Context, hostpolicy.Host, hostpolicy.Desired) error {
		t.Error("changed the firewall")
		return nil
	}
	var out bytes.Buffer
	if err := ApplySecurity(context.Background(), strings.NewReader("not json"), &out, untouched); err == nil {
		t.Fatal("accepted invalid input")
	}
	input := `{"revision":"rev-3","lockdown":"PARANOID"}`
	if err := ApplySecurity(context.Background(), strings.NewReader(input), &out, untouched); err != nil {
		t.Fatal(err)
	}
	if strings.TrimSpace(out.String()) != `{"revision":"rev-3","error":"unknown lockdown \"PARANOID\"","sshPasswordKept":false}` {
		t.Fatalf("result = %s", out.String())
	}
}

func TestRemoveSSHKeyModeRefusesAnUnreadableRequest(t *testing.T) {
	var out bytes.Buffer
	if err := RemoveSSHKey(context.Background(), strings.NewReader("{"), &out); err == nil || out.Len() != 0 {
		t.Fatalf("err = %v, out = %q", err, out.String())
	}
	// A fingerprint that is not SHA256 is refused before anything on the Server is read.
	if err := RemoveSSHKey(context.Background(), strings.NewReader(`{"id":"r1","account":"root","fingerprint":"MD5:aa"}`), &out); err != nil {
		t.Fatal(err)
	}
	var result keyremoval.Result
	if err := json.Unmarshal(out.Bytes(), &result); err != nil || result.State != "FAILED" {
		t.Fatalf("result = %+v %v", result, err)
	}
}

func TestUpdateScriptsAreFixedAndUnknownActionsRefused(t *testing.T) {
	if _, err := runUpdate(context.Background(), "rm -rf /"); err == nil {
		t.Fatal("ran an unknown action")
	}
	if !strings.Contains(updateScripts["UPDATE_ALL"], "DPkg::Lock::Timeout=600") {
		t.Error("UPDATE_ALL does not wait for the apt lock")
	}
}
