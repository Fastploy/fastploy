// SPDX-License-Identifier: Apache-2.0

// Package smallfs gives a test a small filesystem of its own, so it fills a real disk rather than a stand-in for one.
package smallfs

import (
	"fmt"
	"os"
	"os/exec"
	"runtime"
	"strings"
	"testing"
)

// New mounts a filesystem of megabytes until the test ends. It needs root or sudo without a password on Linux, as CI's
// runners have; a machine without either skips the test, and CI never does.
func New(t *testing.T, megabytes int) string {
	t.Helper()
	if runtime.GOOS == "darwin" {
		return ramDisk(t, megabytes)
	}
	directory := t.TempDir()
	options := fmt.Sprintf("size=%dm,mode=0700,uid=%d,gid=%d", megabytes, os.Geteuid(), os.Getegid())
	if output, err := asRoot("mount", "-t", "tmpfs", "-o", options, "fastploy-smallfs", directory); err != nil {
		unavailable(t, output, err)
	}
	t.Cleanup(func() { _, _ = asRoot("umount", "-l", directory) })
	return directory
}

func ramDisk(t *testing.T, megabytes int) string {
	t.Helper()
	output, err := exec.Command("hdiutil", "attach", "-nomount", fmt.Sprintf("ram://%d", megabytes*2048)).Output()
	if err != nil {
		unavailable(t, output, err)
	}
	device := strings.TrimSpace(string(output))
	t.Cleanup(func() { _ = exec.Command("hdiutil", "detach", "-force", device).Run() })
	if output, err := exec.Command("newfs_hfs", device).CombinedOutput(); err != nil {
		unavailable(t, output, err)
	}
	directory := t.TempDir()
	if output, err := exec.Command("mount", "-t", "hfs", "-o", "nobrowse", device, directory).CombinedOutput(); err != nil {
		unavailable(t, output, err)
	}
	t.Cleanup(func() { _ = exec.Command("umount", "-f", directory).Run() })
	return directory
}

func asRoot(name string, args ...string) ([]byte, error) {
	if os.Geteuid() != 0 {
		name, args = "sudo", append([]string{"-n", name}, args...)
	}
	return exec.Command(name, args...).CombinedOutput()
}

func unavailable(t *testing.T, output []byte, err error) {
	t.Helper()
	message := fmt.Sprintf("no small filesystem: %v: %s", err, output)
	if os.Getenv("CI") != "" {
		t.Fatal(message)
	}
	t.Skip(message)
}
