package runtime

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

const (
	chainOne = "-----BEGIN CERTIFICATE-----\none\n-----END CERTIFICATE-----\n"
	chainTwo = "-----BEGIN CERTIFICATE-----\ntwo\n-----END CERTIFICATE-----\n"
)

// sealedFor "seals" a key the way the test's Open opens it: reversed, then base64.
func sealedFor(key string) string {
	return base64.StdEncoding.EncodeToString([]byte(reverse(key)))
}

func reverse(text string) string {
	runes := []rune(text)
	for i, j := 0, len(runes)-1; i < j; i, j = i+1, j-1 {
		runes[i], runes[j] = runes[j], runes[i]
	}
	return string(runes)
}

func servedReplica(chain, key string) v1.Replica {
	replica := testReplica("r-my")
	replica.Spec.Certificate = &v1.ServedCertificate{Path: "/etc/fastploy/tls", Chain: chain, SealedKey: sealedFor(key),
		Reload: []string{"sh", "-c", "mysql -e 'ALTER INSTANCE RELOAD TLS'"}}
	return replica
}

// certificateReconciler opens keys by reversing them, writes certificates under a temporary directory, and records the
// commands exec'd in containers; failReload makes the reload fail.
func certificateReconciler(t *testing.T) (*Reconciler, *fakeRuntime, func() [][]string, func(bool)) {
	t.Helper()
	fake := newFakeRuntime()
	var mu sync.Mutex
	var ran [][]string
	failing := false
	fake.exec = func(_ string, process ExecProcess) (Process, error) {
		mu.Lock()
		defer mu.Unlock()
		ran = append(ran, process.Command)
		done := make(chan struct{})
		close(done)
		code := 0
		if failing {
			code = 1
		}
		return &fakeProcess{done: done, code: code}, nil
	}
	r := newTestReconciler(t, fake)
	r.Secrets = Secrets{Directory: t.TempDir()}
	r.Artifacts = &Artifacts{Open: func(sealed []byte) ([]byte, error) { return []byte(reverse(string(sealed))), nil }}
	return r, fake, func() [][]string {
			mu.Lock()
			defer mu.Unlock()
			return append([][]string{}, ran...)
		}, func(fail bool) {
			mu.Lock()
			defer mu.Unlock()
			failing = fail
		}
}

func readCertificateFile(t *testing.T, r *Reconciler, name string) string {
	t.Helper()
	data, _ := os.ReadFile(filepath.Join(r.Secrets.certificateDirectory("r-my"), name))
	return string(data)
}

// A container that serves a certificate starts with the chain and the opened key bound read-only at its path.
func TestAServedCertificateIsWrittenAndBoundIntoTheContainer(t *testing.T) {
	r, fake, ran, _ := certificateReconciler(t)
	runReconciler(t, r)
	apply(t, r, "1", servedReplica(chainOne, "key one"))
	eventually(t, "it runs", func() bool { return phaseOf(r, "r-my") == v1.PhaseRunning })

	container, _ := fake.container("r-my")
	want := Mount{Source: r.Secrets.certificateDirectory("r-my"), Destination: "/etc/fastploy/tls"}
	if len(container.create.Mounts) != 1 || container.create.Mounts[0] != want {
		t.Fatalf("mounts %+v", container.create.Mounts)
	}
	if readCertificateFile(t, r, "tls.crt") != chainOne || readCertificateFile(t, r, "tls.key") != "key one" {
		t.Fatal("the certificate files are not the chain and the opened key")
	}
	if info, err := os.Stat(r.Secrets.certificateDirectory("r-my")); err != nil || info.Mode().Perm() != 0o755 {
		t.Fatalf("the directory: %v", err)
	}
	if len(ran()) != 0 {
		t.Fatalf("a fresh container reloaded: %v", ran())
	}
}

// A renewed certificate is written into the running container and its reload runs; the container is not replaced.
// A reload that fails is tried again until it passes.
func TestARenewedCertificateIsReloadedWithoutARestart(t *testing.T) {
	r, fake, ran, failReload := certificateReconciler(t)
	runReconciler(t, r)
	apply(t, r, "1", servedReplica(chainOne, "key one"))
	eventually(t, "it runs", func() bool { return phaseOf(r, "r-my") == v1.PhaseRunning })

	failReload(true)
	apply(t, r, "2", servedReplica(chainTwo, "key two"))
	eventually(t, "the reload is tried twice", func() bool { return len(ran()) >= 2 })
	failReload(false)
	eventually(t, "the reload passes", func() bool {
		return r.Secrets.reloaded("r-my") == chainFingerprint(chainTwo)
	})
	if readCertificateFile(t, r, "tls.crt") != chainTwo || readCertificateFile(t, r, "tls.key") != "key two" {
		t.Fatal("the renewed certificate was not written")
	}
	if got := ran()[0]; strings.Join(got, " ") != "sh -c mysql -e 'ALTER INSTANCE RELOAD TLS'" {
		t.Fatalf("ran %v", got)
	}
	if fake.count("create r-my") != 1 {
		t.Fatalf("the container was replaced: %v", fake.called())
	}
	settled := len(ran())
	fake.mu.Lock()
	passes := fake.lists
	fake.mu.Unlock()
	apply(t, r, "3", servedReplica(chainTwo, "key two"))
	eventually(t, "more passes", func() bool { fake.mu.Lock(); defer fake.mu.Unlock(); return fake.lists > passes+5 })
	if len(ran()) != settled {
		t.Fatal("a loaded certificate was reloaded again")
	}
}

// Until a renewed chain's reload has passed, the Agent never records it as loaded, so an Agent stopped mid-renewal
// reloads it again when it comes back.
func TestARenewedCertificateIsNotRecordedAsLoadedBeforeItsReload(t *testing.T) {
	r, fake, _, _ := certificateReconciler(t)
	runReconciler(t, r)
	apply(t, r, "1", servedReplica(chainOne, "key one"))
	eventually(t, "it runs", func() bool { return phaseOf(r, "r-my") == v1.PhaseRunning })

	var mu sync.Mutex
	var early []string
	fake.mu.Lock()
	scripted := fake.exec
	fake.exec = func(id string, process ExecProcess) (Process, error) {
		if mark := r.Secrets.reloaded(id); mark != "" {
			mu.Lock()
			early = append(early, mark)
			mu.Unlock()
		}
		return scripted(id, process)
	}
	fake.mu.Unlock()
	apply(t, r, "2", servedReplica(chainTwo, "key two"))
	eventually(t, "the reload passes", func() bool { return r.Secrets.reloaded("r-my") == chainFingerprint(chainTwo) })
	mu.Lock()
	defer mu.Unlock()
	if len(early) != 0 {
		t.Fatalf("the chain was recorded as loaded before its reload ran: %v", early)
	}
}

func TestACertificateWhoseKeyDoesNotOpenStopsTheStart(t *testing.T) {
	r, fake, _, _ := certificateReconciler(t)
	r.Artifacts.Open = func([]byte) ([]byte, error) { return nil, errors.New("not sealed to this Server") }
	runReconciler(t, r)
	apply(t, r, "1", servedReplica(chainOne, "key one"))
	eventually(t, "it backs off", func() bool {
		status := statusOf(r, "r-my")
		return status.Message != nil && strings.Contains(*status.Message, "not sealed to this Server")
	})
	if _, made := fake.container("r-my"); made {
		t.Fatal("a container was made without its certificate")
	}
}

func TestTheSpecHashLeavesTheCertificateOut(t *testing.T) {
	one, two := servedReplica(chainOne, "key one"), servedReplica(chainTwo, "key two")
	if specHash(one) != specHash(two) {
		t.Fatal("a renewed certificate changed the hash")
	}
	elsewhere := servedReplica(chainOne, "key one")
	elsewhere.Spec.Certificate.Path = "/etc/mysql/tls"
	if specHash(elsewhere) == specHash(one) {
		t.Fatal("the path is part of the hash")
	}

	// A spec without a certificate hashes the same, so no running container is replaced.
	plain := testReplica("r-a")
	encoded, _ := json.Marshal(plain.Spec)
	before := bytes.Replace(encoded, []byte(`,"certificate":null`), nil, 1)
	sum := sha256.Sum256(append(append(before, '\n'), plain.Priority...))
	if specHash(plain) != hex.EncodeToString(sum[:]) {
		t.Fatal("a spec without a certificate hashes differently")
	}
}

func TestTheDocumentRefusesBadCertificates(t *testing.T) {
	for name, change := range map[string]func(*v1.ServedCertificate){
		"is not an absolute": func(c *v1.ServedCertificate) { c.Path = "etc/tls" },
		"no PEM chain":       func(c *v1.ServedCertificate) { c.Chain = "nope" },
		"not base64":         func(c *v1.ServedCertificate) { c.SealedKey = "%%%" },
		"no reload command":  func(c *v1.ServedCertificate) { c.Reload = nil },
	} {
		replica := servedReplica(chainOne, "key")
		change(replica.Spec.Certificate)
		err := Validate(v1.WorkloadsDesired{Replicas: []v1.Replica{replica}})
		if err == nil || !strings.Contains(err.Error(), name) {
			t.Errorf("%s: %v", name, err)
		}
	}
}
