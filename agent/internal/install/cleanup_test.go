package install

import (
	"context"
	"errors"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

const cleanupWorkID = "0a1b2c3d-0002-4000-8000-000000000002"

// fakeSystemd answers systemd-run and systemctl as the cleanup asks them, and keeps the unit files written.
type fakeSystemd struct {
	calls   []string
	files   map[string]string
	answers map[string][]string
	fail    map[string]error
}

func newFakeSystemd() *fakeSystemd {
	return &fakeSystemd{files: map[string]string{}, answers: map[string][]string{}, fail: map[string]error{}}
}

func (s *fakeSystemd) run(_ context.Context, name string, args ...string) ([]byte, error) {
	call := strings.Join(append([]string{name}, args...), " ")
	s.calls = append(s.calls, call)
	if answers := s.answers[call]; len(answers) > 0 {
		s.answers[call] = answers[1:]
		if strings.HasPrefix(answers[0], "error:") {
			return []byte(strings.TrimPrefix(answers[0], "error:")), errors.New("exit status 1")
		}
		return []byte(answers[0]), nil
	}
	if err := s.fail[name]; err != nil {
		return []byte("step 5, firewall: nft failed\n"), err
	}
	return []byte("Fastploy is removed from this Server.\n"), nil
}

func (s *fakeSystemd) cleanup() Cleanup {
	return Cleanup{Run: s.run, Binary: "/usr/local/bin/fastploy-agent", Units: "/etc/systemd/system",
		Poll: time.Millisecond, WriteFile: func(path string, data []byte, _ os.FileMode) error {
			s.files[path] = string(data)
			return nil
		}}
}

func cleanupWork(mode string, eraseData bool) (v1.Work, *v1.Cleanup) {
	return v1.Work{ID: cleanupWorkID, Kind: v1.KindCleanup}, &v1.Cleanup{Mode: mode, EraseData: eraseData}
}

func TestCleanupUninstallsOutsideTheSandboxAndKeepsTheAgent(t *testing.T) {
	systemd := newFakeSystemd()
	item, payload := cleanupWork("UNINSTALL", true)
	outcome := systemd.cleanup().Executor()(ctx, item, payload)
	if outcome.State != v1.ResultSucceeded || !strings.Contains(outcome.Output, "removed") {
		t.Fatalf("outcome %+v", outcome)
	}
	want := "systemd-run --wait --pipe --quiet --collect --unit fastploy-cleanup-" + cleanupWorkID +
		" --property RuntimeMaxSec=3600 /usr/local/bin/fastploy-agent uninstall --keep-agent --erase-data"
	if !slices.Equal(systemd.calls, []string{want}) {
		t.Fatalf("calls %v", systemd.calls)
	}
}

// A redelivery while the first uninstall still runs must not start a second one beside it: the unit is
// named after the work item, so systemd refuses the second, which waits for the first and then checks again.
func TestARedeliveredUninstallWaitsForTheOneRunning(t *testing.T) {
	systemd := newFakeSystemd()
	unit := "fastploy-cleanup-" + cleanupWorkID
	start := "systemd-run --wait --pipe --quiet --collect --unit " + unit +
		" --property RuntimeMaxSec=3600 /usr/local/bin/fastploy-agent uninstall --keep-agent"
	systemd.answers[start] = []string{"error:Failed to start transient service unit: Unit " + unit +
		".service was already loaded or has a fragment file.\n"}
	active := "systemctl is-active " + unit + ".service"
	systemd.answers[active] = []string{"active\n", "active\n", "error:inactive\n"}
	item, payload := cleanupWork("UNINSTALL", false)
	if outcome := systemd.cleanup().Executor()(ctx, item, payload); outcome.State != v1.ResultSucceeded {
		t.Fatalf("outcome %+v", outcome)
	}
	if !slices.Equal(systemd.calls, []string{start, active, active, active, start}) {
		t.Fatalf("calls %v", systemd.calls)
	}
}

// FINALIZE answers before the Agent goes, and the removal must survive a reboot in the meantime: a timer
// on disk fires 30 seconds after it is started or after the next boot, and the removal waits for the result.
func TestFinalizeArmsATimerThatSurvivesAReboot(t *testing.T) {
	systemd := newFakeSystemd()
	item, payload := cleanupWork("FINALIZE", false)
	outcome := systemd.cleanup().Executor()(ctx, item, payload)
	if outcome.State != v1.ResultSucceeded {
		t.Fatalf("outcome %+v", outcome)
	}
	service := systemd.files["/etc/systemd/system/fastploy-finalize.service"]
	timer := systemd.files["/etc/systemd/system/fastploy-finalize.timer"]
	if !strings.Contains(service, "ExecStart=/usr/local/bin/fastploy-agent uninstall --finalize "+cleanupWorkID+"\n") ||
		!strings.Contains(timer, "OnActiveSec=30s\n") || !strings.Contains(timer, "OnBootSec=30s\n") ||
		!strings.Contains(timer, "WantedBy=timers.target\n") {
		t.Fatalf("service:\n%s\ntimer:\n%s", service, timer)
	}
	want := []string{"systemctl daemon-reload", "systemctl enable fastploy-finalize.timer",
		"systemctl restart fastploy-finalize.timer"}
	if !slices.Equal(systemd.calls, want) {
		t.Fatalf("calls %v", systemd.calls)
	}
}

func TestCleanupThatFailsSaysWhy(t *testing.T) {
	for _, mode := range []string{"UNINSTALL", "FINALIZE"} {
		systemd := newFakeSystemd()
		systemd.fail["systemd-run"], systemd.fail["systemctl"] = errors.New("exit status 1"), errors.New("exit status 1")
		item, payload := cleanupWork(mode, false)
		outcome := systemd.cleanup().Executor()(ctx, item, payload)
		if outcome.State != v1.ResultFailed || !strings.Contains(outcome.Error, "exit status 1") {
			t.Fatalf("%s: outcome %+v", mode, outcome)
		}
	}
	item, payload := cleanupWork("SHRED", false)
	if outcome := newFakeSystemd().cleanup().Executor()(ctx, item, payload); outcome.State != v1.ResultFailed {
		t.Fatalf("outcome %+v", outcome)
	}
}
