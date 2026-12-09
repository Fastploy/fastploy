//go:build integration

package runtime

import (
	"path/filepath"
	"strings"
	"testing"
)

// TestRuntimeCheckDropsPrivileges runs the runtime check on the real containerd: the container fastploy-init starts
// in drops from root to nobody and exits, and nothing of it is left. A check that cannot drop fails with its output.
func TestRuntimeCheckDropsPrivileges(t *testing.T) {
	runtime := &Containerd{Address: integrationRuntime.Address, Logger: integrationRuntime.Logger,
		Logs: integrationRuntime.Logs, FIFOs: integrationRuntime.FIFOs, Checks: t.TempDir(),
		Cgroups: integrationRuntime.Cgroups, Runc: integrationRuntime.Runc}
	t.Cleanup(func() { _ = runtime.Close() })
	check := RuntimeCheck{Runtime: runtime, Init: filepath.Join(integrationBinaries, InitBinary)}
	if err := check.Run(t.Context()); err != nil {
		t.Fatalf("the runtime check failed: %v", err)
	}
	if _, err := runtime.Get(t.Context(), checkID); err == nil {
		t.Fatal("the check's container was left behind")
	}
	// Any other program than fastploy-init exits without dropping: /bin/false stands in for one that cannot.
	broken := RuntimeCheck{Runtime: runtime, Init: "/bin/false"}
	err := broken.Run(t.Context())
	if err == nil || !strings.Contains(err.Error(), "could not drop to an unprivileged user") {
		t.Fatalf("a check whose process fails = %v, want the reason", err)
	}
}
