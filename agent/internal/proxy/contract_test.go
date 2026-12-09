package proxy

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"github.com/fastploy/fastploy/agent/internal/hostpolicy"
	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

// contractDocument is what src/__tests__/integration/server/runtime/app-protection.integration.spec.ts hands this
// test: a proxy.config the control plane rendered from PostgreSQL, and the control socket of a real fastploy-proxy it
// started. Each certificate's sealedKey holds the key already opened with the Server's sealing key, so the opener
// passes it through; sealing has its own tests.
type contractDocument struct {
	Revision  string          `json:"revision"`
	Config    json.RawMessage `json:"config"`
	Socket    string          `json:"socket"`
	Directory string          `json:"directory"`
}

// TestContractAppliesTheControlPlaneDocument runs the Agent's own proxy.config work, decoding, validation, rendering
// and the push, against a real fastploy-proxy. Elsewhere it skips.
func TestContractAppliesTheControlPlaneDocument(t *testing.T) {
	path := os.Getenv("FASTPLOY_CONTRACT_PROXY_DOCUMENT")
	if path == "" {
		t.Skip("runs from the control plane's app-protection.integration.spec.ts")
	}
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var document contractDocument
	if err := json.Unmarshal(data, &document); err != nil {
		t.Fatal(err)
	}
	var config v1.ProxyConfig
	if err := v1.Decode(document.Config, &config); err != nil {
		t.Fatalf("the control plane's document does not decode: %v", err)
	}
	proxy := &Proxy{
		Paths: Paths{
			Desired:      filepath.Join(document.Directory, "desired.json"),
			Certificates: filepath.Join(document.Directory, "certs"),
			Control:      document.Socket,
		},
		Host: hostpolicy.SystemHost(),
		Open: func(opened []byte) ([]byte, error) { return opened, nil },
	}
	outcome := proxy.Execute(context.Background(), item(document.Revision), &config)
	if outcome.State != v1.ResultSucceeded {
		t.Fatalf("the proxy document was not applied: %+v", outcome)
	}
	t.Log(outcome.Output)
}
