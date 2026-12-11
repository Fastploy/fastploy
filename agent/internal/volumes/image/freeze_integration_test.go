//go:build integration && linux

package image

import (
	"bufio"
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

// freezeChild names the volume filesystem a child test process snapshots and is killed in, mid-freeze.
const freezeChild = "FP_FREEZE_CHILD_ROOT"

// The child of TestAnAgentKilledMidFreezeLeavesNoVolumeFrozen: it freezes the mounted volume for a snapshot, says so,
// and waits there to be killed, as an Agent stopped by kill -9 in the window would be.
func TestFreezeChild(t *testing.T) {
	root := os.Getenv(freezeChild)
	if root == "" {
		t.Skip("run by TestAnAgentKilledMidFreezeLeavesNoVolumeFrozen")
	}
	store, err := Open(Config{Root: root, ThawTimer: true})
	if err != nil {
		t.Fatal(err)
	}
	whileFrozen = func() {
		os.Stdout.WriteString("frozen\n")
		select {}
	}
	_, err = store.CreateSnapshot(context.Background(), "snapshot-killed", "vol-frozen")
	t.Fatalf("the snapshot ended: %v", err)
}

// An Agent killed with SIGKILL while a volume is frozen leaves it frozen only until the transient thaw timer fires,
// outside the Agent; the half-made snapshot is never recorded, and the next snapshot of the volume works.
func TestAnAgentKilledMidFreezeLeavesNoVolumeFrozen(t *testing.T) {
	ctx := context.Background()
	root := volumeFilesystem(t, "4G")
	store, err := Open(Config{Root: root, ThawTimer: true})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := store.CreateVolume(ctx, "vol-frozen", Size{Required: gib}, Source{}, Format{}); err != nil {
		t.Fatal(err)
	}
	staging, unmount := mountVolume(t, store, "vol-frozen")
	defer unmount()

	child := exec.Command(os.Args[0], "-test.run=^TestFreezeChild$", "-test.v")
	child.Env = append(os.Environ(), freezeChild+"="+root)
	stdout, err := child.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := child.Start(); err != nil {
		t.Fatal(err)
	}
	if !frozenSaid(bufio.NewScanner(stdout)) {
		_ = child.Process.Kill()
		t.Fatalf("the child never froze the volume: %v", child.Wait())
	}
	if err := child.Process.Signal(syscall.SIGKILL); err != nil {
		t.Fatal(err)
	}
	_ = child.Wait()
	killedAt := time.Now()

	// A write blocks while the volume is frozen and goes through once the thaw timer thawed it.
	written := make(chan error, 1)
	go func() { written <- os.WriteFile(filepath.Join(staging, "after"), []byte("thawed"), 0o600) }()
	select {
	case err := <-written:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(2 * time.Minute):
		t.Fatal("the volume stayed frozen after the Agent was killed")
	}
	t.Logf("TIMING thawed %d ms after the kill", time.Since(killedAt).Milliseconds())
	if _, err := os.Stat(store.files.snapshotRecord("snapshot-killed")); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("the killed snapshot was recorded: %v", err)
	}
	if _, err := store.CreateSnapshot(ctx, "snapshot-after", "vol-frozen"); err != nil {
		t.Fatalf("a snapshot after the kill: %v", err)
	}
	if _, err := os.Stat(store.files.snapshotImage("snapshot-killed") + ".tmp"); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("the killed snapshot's unfinished image stays: %v", err)
	}
	if output, err := run(ctx, "systemctl", "list-units", "--all", "--no-legend", "fastploy-thaw-*",
		"fastploy-frozen-*"); err != nil ||
		strings.TrimSpace(string(output)) != "" {
		t.Errorf("thaw units left: %q, %v", output, err)
	}
	for _, snapshot := range []string{"snapshot-after"} {
		if err := store.DeleteSnapshot(ctx, snapshot); err != nil {
			t.Error(err)
		}
	}
}

// The thaw service an Agent killed after arming it left (drill 12) blocks no later snapshot of the volume, and a
// snapshot leaves no thaw unit behind.
func TestAThawServiceAnEarlierAttemptLeftBlocksNoSnapshot(t *testing.T) {
	ctx := context.Background()
	store, err := Open(Config{Root: volumeFilesystem(t, "4G"), ThawTimer: true})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := store.CreateVolume(ctx, "vol-left", Size{Required: gib}, Source{}, Format{}); err != nil {
		t.Fatal(err)
	}
	staging, unmount := mountVolume(t, store, "vol-left")
	defer unmount()
	if _, err := run(ctx, "systemd-run", thawService("vol-left", staging)...); err != nil {
		t.Fatal(err)
	}
	if _, err := store.CreateSnapshot(ctx, "snapshot-left", "vol-left"); err != nil {
		t.Fatalf("a snapshot with a thaw service left: %v", err)
	}
	if output, err := run(ctx, "systemctl", "list-units", "--all", "--no-legend", "fastploy-thaw-*",
		"fastploy-frozen-*"); err != nil || strings.TrimSpace(string(output)) != "" {
		t.Errorf("thaw units left: %q, %v", output, err)
	}
	if err := store.DeleteSnapshot(ctx, "snapshot-left"); err != nil {
		t.Error(err)
	}
}

// A snapshot staged for a task is mounted read-only with what the volume held when it was taken, whatever is written
// to the volume after; it cannot be deleted while staged, and is once unstaged.
func TestASnapshotIsStagedReadOnly(t *testing.T) {
	ctx := context.Background()
	staging := t.TempDir()
	store, err := Open(Config{Root: volumeFilesystem(t, "4G"), ThawTimer: true, Staging: staging})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := store.CreateVolume(ctx, "vol-live", Size{Required: gib}, Source{}, Format{}); err != nil {
		t.Fatal(err)
	}
	live, err := store.Stage(ctx, "vol-live", nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(live, "notes"), []byte("before"), 0o600); err != nil {
		t.Fatal(err)
	}
	snapshot, err := store.CreateSnapshot(ctx, "snapshot-read", "vol-live")
	if err != nil {
		t.Fatal(err)
	}
	if snapshot.BlockedMicroseconds <= 0 {
		t.Errorf("a mounted volume's snapshot reports no freeze: %+v", snapshot)
	}
	if err := os.WriteFile(filepath.Join(live, "notes"), []byte("after"), 0o600); err != nil {
		t.Fatal(err)
	}
	read, err := store.StageSnapshot(ctx, "snapshot-read")
	if err != nil {
		t.Fatal(err)
	}
	if again, err := store.StageSnapshot(ctx, "snapshot-read"); err != nil || again != read {
		t.Fatalf("staged again: %q, %v", again, err)
	}
	if data, err := os.ReadFile(filepath.Join(read, "notes")); err != nil || string(data) != "before" {
		t.Fatalf("the snapshot holds %q, %v", data, err)
	}
	if err := os.WriteFile(filepath.Join(read, "notes"), []byte("changed"), 0o600); !errors.Is(err, syscall.EROFS) {
		t.Fatalf("wrote to a staged snapshot: %v", err)
	}
	if err := store.DeleteSnapshot(ctx, "snapshot-read"); !errors.Is(err, ErrInUse) {
		t.Fatalf("deleted a staged snapshot: %v", err)
	}
	for _, name := range []string{"snapshot-read", "vol-live"} {
		if err := store.Unstage(ctx, name); err != nil {
			t.Fatal(err)
		}
	}
	if err := store.DeleteSnapshot(ctx, "snapshot-read"); err != nil {
		t.Fatal(err)
	}
	if err := store.DeleteVolume(ctx, "vol-live"); err != nil {
		t.Fatal(err)
	}
}

// frozenSaid reads the child's output until it says it froze the volume; false when it ended first.
func frozenSaid(lines *bufio.Scanner) bool {
	for lines.Scan() {
		if lines.Text() == "frozen" {
			return true
		}
	}
	return false
}
