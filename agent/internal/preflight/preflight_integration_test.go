//go:build integration && linux

// These tests run the preflight against the real Server they run on, as root, in a throwaway Incus guest on the test
// bed (the go-integration job), whose small root and memory the checks refuse, so they assert what is measured and how
// a refusal reads, not that the guest passes.
package preflight

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func requireRoot(t *testing.T) {
	t.Helper()
	if os.Geteuid() != 0 {
		t.Fatal("these tests need root: run them in a T1 guest")
	}
}

func TestThePreflightReadsThisServer(t *testing.T) {
	requireRoot(t)
	report, err := Run(context.Background(), SystemHost(), Options{})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := json.Marshal(report); err != nil {
		t.Fatal(err)
	}
	byName := map[string]Check{}
	for _, check := range report.Checks {
		byName[check.Name] = check
		if !check.Passed && (check.Refusal == "" || !strings.HasPrefix(check.Message(), check.Name+": ")) {
			t.Errorf("%s refuses without its rule: %+v", check.Name, check)
		}
	}
	if !byName[CheckOS].Passed || !byName[CheckArchitecture].Passed {
		t.Fatalf("the guest is not a supported Ubuntu on amd64 or arm64: %+v %+v", byName[CheckOS], byName[CheckArchitecture])
	}
	if report.Fsync == nil || report.Fsync.RootP99Micros <= 0 {
		t.Fatalf("fsync on the root was not measured: %+v", byName[CheckFsync])
	}
	t.Logf("%s", report.Summary())
	for _, check := range report.Checks {
		t.Logf("%-14s passed=%v %s", check.Name, check.Passed, check.Value)
	}
}

// Both loop layers are built, measured inside and taken apart again: no loop device or mount is left behind.
func TestFsyncInsideAVolumeThroughBothLoopLayers(t *testing.T) {
	requireRoot(t)
	if _, err := exec.LookPath("mkfs.xfs"); err != nil {
		t.Fatal("mkfs.xfs is missing: the T1 guest installs xfsprogs")
	}
	// Beside the Server's data, as the preflight builds it: /tmp may be a tmpfs, whose 2 GiB would be memory.
	directory, err := os.MkdirTemp("/var/lib", "fastploy-preflight-test-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(directory) })
	latency, err := SystemHost().FsyncVolume(context.Background(), directory)
	if err != nil {
		t.Fatal(err)
	}
	if latency.P99 <= 0 || latency.P50 > latency.P99 {
		t.Fatalf("latency %+v", latency)
	}
	// Loop devices are the kernel's, shared with other guests: only those backed by this test's files count.
	if left := loopsUnder(t, directory); left != "" {
		t.Fatalf("loop devices left:\n%s", left)
	}
	entries, err := os.ReadDir(directory)
	if err != nil || len(entries) != 0 {
		t.Fatalf("left %v: %v", entries, err)
	}
	t.Logf("fsync inside a volume: p50 %s, p99 %s", latency.P50, latency.P99)
}

func loopsUnder(t *testing.T, directory string) string {
	t.Helper()
	output, err := exec.Command("losetup", "--list", "--noheadings", "--output", "NAME,BACK-FILE").Output()
	if err != nil {
		t.Fatal(err)
	}
	left := []string{}
	for line := range strings.SplitSeq(string(output), "\n") {
		if strings.Contains(line, directory) {
			left = append(left, line)
		}
	}
	return strings.Join(left, "\n")
}

// A measurement killed while its volume was mounted: the next preflight takes it apart.
func TestAKilledMeasurementsLeftoversAreRemoved(t *testing.T) {
	requireRoot(t)
	location, err := os.MkdirTemp("/var/lib", "fastploy-preflight-test-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(location) })
	// 999999 is above every default pid_max but the largest, so no live process has it.
	leftover := filepath.Join(location, ".fastploy-preflight-volume-999999-abc")
	outer := filepath.Join(leftover, "outer")
	for _, command := range [][]string{
		{"mkdir", "-p", outer},
		{"truncate", "-s", "300M", filepath.Join(leftover, "outer.img")},
		{"mkfs.xfs", "-q", filepath.Join(leftover, "outer.img")},
		{"mount", "-o", "loop", filepath.Join(leftover, "outer.img"), outer},
	} {
		if output, err := exec.Command(command[0], command[1:]...).CombinedOutput(); err != nil {
			t.Fatalf("%v: %v\n%s", command, err, output)
		}
	}
	if _, err := SystemHost().FsyncRoot(context.Background(), location); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(leftover); !os.IsNotExist(err) {
		t.Fatalf("the leftover is still there: %v", err)
	}
	if left := loopsUnder(t, location); left != "" {
		t.Fatalf("loop devices left:\n%s", left)
	}
}
