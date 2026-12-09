package keyremoval

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/fastploy/fastploy/agent/internal/hostsecurity"
)

const (
	keyA   = "AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl"
	printA = "SHA256:+DiY3wvvV6TuJJhbpZisF/zLDA0zPMSvHdkr4UvCOqU"
	keyB   = "AAAAC3NzaC1lZDI1NTE5AAAAIHQ2lpYaQs+kQ0B0kBWv1C8o5+DrZYfJRxF2Ip3Xn0v1"
)

// testHost reads real files, except /etc/passwd, and has no OpenSSH, so sshd's default key files apply.
type testHost struct {
	hostsecurity.Host
	passwd string
}

func (h testHost) ReadFile(path string) ([]byte, error) {
	if path == "/etc/passwd" {
		return []byte(h.passwd), nil
	}
	return os.ReadFile(path)
}

func (testHost) Run(context.Context, string, ...string) ([]byte, error) {
	return nil, errors.New("sshd: not found")
}

func server(t *testing.T) (testHost, string) {
	home := t.TempDir()
	if err := os.MkdirAll(filepath.Join(home, ".ssh"), 0o700); err != nil {
		t.Fatal(err)
	}
	passwd := "root:x:0:0:root:" + home + ":/bin/bash\nnobody:x:65534:65534::/nonexistent:/usr/sbin/nologin\n"
	return testHost{Host: hostsecurity.SystemHost(), passwd: passwd}, home
}

func write(t *testing.T, path, content string, mode os.FileMode) {
	t.Helper()
	if err := os.WriteFile(path, []byte(content), mode); err != nil {
		t.Fatal(err)
	}
}

func read(t *testing.T, path string) string {
	t.Helper()
	content, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return string(content)
}

func TestRemoveDeletesOnlyTheKeyAndKeepsEveryOtherByte(t *testing.T) {
	host, home := server(t)
	file := filepath.Join(home, ".ssh", "authorized_keys")
	original := "# keep this comment\r\n" +
		`from="10.0.0.0/8" ssh-ed25519 ` + keyA + " old laptop\r\n" +
		"this line is malformed\r\n" +
		`command="/bin/true" ssh-ed25519 ` + keyB + " ci\r\n" +
		"ssh-ed25519 " + keyA + " the same key again"
	write(t, file, original, 0o600)
	second := filepath.Join(home, ".ssh", "authorized_keys2")
	write(t, second, "ssh-ed25519 "+keyB+"\n", 0o640)

	result := Remove(context.Background(), host, Request{ID: "r1", Account: "root", Fingerprint: printA})

	if result != (Result{ID: "r1", State: "SUCCEEDED", Removed: 2}) {
		t.Fatalf("result = %+v", result)
	}
	want := "# keep this comment\r\nthis line is malformed\r\n" + `command="/bin/true" ssh-ed25519 ` + keyB + " ci\r\n"
	if got := read(t, file); got != want {
		t.Fatalf("file = %q", got)
	}
	info, _ := os.Stat(file)
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("mode = %v", info.Mode())
	}
	if read(t, second) != "ssh-ed25519 "+keyB+"\n" {
		t.Fatal("a file without the key changed")
	}
	entries, _ := os.ReadDir(filepath.Join(home, ".ssh"))
	if len(entries) != 2 {
		t.Fatalf("left behind: %v", entries)
	}
}

func TestRemoveRewritesASymlinkedFileWhereItPoints(t *testing.T) {
	host, home := server(t)
	shared := filepath.Join(t.TempDir(), "keys")
	write(t, shared, "ssh-ed25519 "+keyA+"\nssh-ed25519 "+keyB+"\n", 0o644)
	link := filepath.Join(home, ".ssh", "authorized_keys")
	if err := os.Symlink(shared, link); err != nil {
		t.Fatal(err)
	}
	// authorized_keys2 points at the same file: it is rewritten once.
	if err := os.Symlink(shared, filepath.Join(home, ".ssh", "authorized_keys2")); err != nil {
		t.Fatal(err)
	}

	result := Remove(context.Background(), host, Request{ID: "r1", Account: "root", Fingerprint: printA})

	if result.State != "SUCCEEDED" || result.Removed != 1 {
		t.Fatalf("result = %+v", result)
	}
	if target, err := os.Readlink(link); err != nil || target != shared {
		t.Fatalf("the link was replaced: %q %v", target, err)
	}
	if read(t, shared) != "ssh-ed25519 "+keyB+"\n" {
		t.Fatalf("shared = %q", read(t, shared))
	}
}

func TestRemoveSaysWhyNothingWasRemoved(t *testing.T) {
	host, home := server(t)
	write(t, filepath.Join(home, ".ssh", "authorized_keys"), "ssh-ed25519 "+keyB+"\n", 0o600)
	cases := map[Request]string{
		{ID: "r1", Account: "root", Fingerprint: printA}:      "The key is no longer on the Server.",
		{ID: "r1", Account: "nobody", Fingerprint: printA}:    "The account nobody cannot sign in on this Server.",
		{ID: "r1", Account: "root", Fingerprint: "MD5:aa:bb"}: "Fastploy names keys by their SHA256 fingerprint.",
	}
	for request, want := range cases {
		if result := Remove(context.Background(), host, request); result.State != "FAILED" || result.Error != want {
			t.Errorf("%+v: %+v", request, result)
		}
	}
	if result := Remove(context.Background(), failingPasswd{}, Request{ID: "r1", Account: "root", Fingerprint: printA}); result.State != "FAILED" || result.Error == "" {
		t.Fatalf("no passwd: %+v", result)
	}
}

type failingPasswd struct{ hostsecurity.Host }

func (failingPasswd) ReadFile(string) ([]byte, error) { return nil, os.ErrPermission }

func TestRemoveRetriesAFileThatChangedAndGivesUpWhenItKeepsChanging(t *testing.T) {
	host, home := server(t)
	file := filepath.Join(home, ".ssh", "authorized_keys")
	write(t, file, "ssh-ed25519 "+keyA+"\n", 0o600)
	t.Cleanup(func() { readCurrent = os.ReadFile })

	// cloud-init adds a key while Fastploy rewrites the file: Fastploy reads it again and keeps the new key.
	changed := false
	readCurrent = func(path string) ([]byte, error) {
		if !changed {
			changed = true
			write(t, path, "ssh-ed25519 "+keyA+"\nssh-ed25519 "+keyB+" added\n", 0o600)
		}
		return os.ReadFile(path)
	}
	if result := Remove(context.Background(), host, Request{ID: "r1", Account: "root", Fingerprint: printA}); result.State != "SUCCEEDED" {
		t.Fatalf("result = %+v", result)
	}
	if read(t, file) != "ssh-ed25519 "+keyB+" added\n" {
		t.Fatalf("file = %q", read(t, file))
	}

	write(t, file, "ssh-ed25519 "+keyA+"\n", 0o600)
	readCurrent = func(string) ([]byte, error) { return []byte("something else"), nil }
	result := Remove(context.Background(), host, Request{ID: "r2", Account: "root", Fingerprint: printA})
	if result.State != "FAILED" || result.Removed != 0 || !strings.Contains(result.Error, "kept changing") {
		t.Fatalf("result = %+v", result)
	}
	if read(t, file) != "ssh-ed25519 "+keyA+"\n" {
		t.Fatal("a file that kept changing was rewritten")
	}
}
