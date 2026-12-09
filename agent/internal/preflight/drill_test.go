//go:build drill && linux

// These tests hold the preflight to tools the integration guest does not have by default, fio and btrfs-progs:
// tools/drills/dr-1-preflight.sh runs them and installs both in its guest. They check that the fsync
// measurement is within 20% of fio's on the same guest, and loop mode is refused on a btrfs root.
package preflight

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

// fioP99 runs etcd's fio recipe in directory and returns the p99 of its fdatasync calls. It writes as many blocks as
// the preflight does, 1,000 rather than the recipe's 22 MiB, so both sample the disk over the same span: the recipe's
// ten times longer run takes in more of a shared disk's bursts.
func fioP99(t *testing.T, directory string) time.Duration {
	t.Helper()
	size := fmt.Sprintf("--size=%d", fsyncWriteBytes*fsyncWrites)
	output, err := exec.Command("fio", "--rw=write", "--ioengine=sync", "--fdatasync=1", "--directory="+directory,
		size, "--bs=2300", "--name=etcd", "--output-format=json").Output()
	if err != nil {
		t.Fatalf("fio: %v", err)
	}
	var result struct {
		Jobs []struct {
			Sync struct {
				LatNs struct {
					Percentile map[string]float64 `json:"percentile"`
				} `json:"lat_ns"`
			} `json:"sync"`
		} `json:"jobs"`
	}
	if err := json.Unmarshal(output, &result); err != nil || len(result.Jobs) != 1 {
		t.Fatalf("fio's output: %v\n%s", err, output)
	}
	p99, ok := result.Jobs[0].Sync.LatNs.Percentile["99.000000"]
	if !ok {
		t.Fatalf("fio reported no fdatasync p99:\n%s", output)
	}
	_ = os.RemoveAll(filepath.Join(directory, "etcd.0.0"))
	return time.Duration(p99)
}

func median(values []time.Duration) time.Duration {
	sorted := slices.Sorted(slices.Values(values))
	return sorted[len(sorted)/2]
}

// Seven runs of each, interleaved, so a burst of the shared disk's other load falls on both; their medians compared.
func TestFsyncIsWithinTwentyPercentOfFio(t *testing.T) {
	if _, err := exec.LookPath("fio"); err != nil {
		t.Fatal("fio is missing: dr-1-preflight.sh installs it")
	}
	directory := os.Getenv("FASTPLOY_FSYNC_DIRECTORY")
	if directory == "" {
		directory = "/var/lib"
	}
	ours, theirs := []time.Duration{}, []time.Duration{}
	for range 7 {
		fio := fioP99(t, directory)
		latency, err := SystemHost().FsyncRoot(context.Background(), directory)
		if err != nil {
			t.Fatal(err)
		}
		ours, theirs = append(ours, latency.P99), append(theirs, fio)
	}
	got, want := median(ours), median(theirs)
	difference := math.Abs(float64(got-want)) / float64(want)
	t.Logf("fsync p99 in %s: ours %v (runs %v), fio %v (runs %v), %.1f%% apart", directory, got, ours, want, theirs,
		difference*100)
	if difference > 0.2 {
		t.Fatalf("the measurement is %.1f%% from fio's", difference*100)
	}
}

// A btrfs root refuses loop mode with its reason, on a real btrfs filesystem.
func TestLoopModeIsRefusedOnABtrfsRoot(t *testing.T) {
	if _, err := exec.LookPath("mkfs.btrfs"); err != nil {
		t.Fatal("mkfs.btrfs is missing: dr-1-preflight.sh installs btrfs-progs")
	}
	directory, err := os.MkdirTemp("/var/lib", "fastploy-btrfs-test-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(directory) })
	image, mountpoint := filepath.Join(directory, "root.img"), filepath.Join(directory, "root")
	run := func(name string, args ...string) {
		t.Helper()
		if output, err := exec.Command(name, args...).CombinedOutput(); err != nil {
			t.Fatalf("%s %s: %v\n%s", name, strings.Join(args, " "), err, output)
		}
	}
	run("truncate", "-s", "100G", image)
	run("mkfs.btrfs", "-q", image)
	if err := os.Mkdir(mountpoint, 0o755); err != nil {
		t.Fatal(err)
	}
	run("mount", "-o", "loop", image, mountpoint)
	t.Cleanup(func() { _ = exec.Command("umount", "-d", mountpoint).Run() })
	report, err := Run(context.Background(), SystemHost(), Options{DataLocation: mountpoint})
	if err != nil {
		t.Fatal(err)
	}
	want := "Loop file: the root filesystem is btrfs, loop mode needs ext4 or XFS: name a device for volumes with --volume-device."
	if !slices.Contains(report.Refusals(), want) {
		t.Fatalf("refusals %q", report.Refusals())
	}
	t.Log(want)
}
