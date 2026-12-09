package runtime

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

func walReplica(policy string) v1.Replica {
	replica := testReplica("r-wal")
	replica.Role = v1.RoleBackup
	replica.WALStream = &v1.WALStream{Policy: policy}
	return replica
}

// walReconciler runs WAL streams with their spools and credentials under temporary directories.
func walReconciler(t *testing.T, s *sealer, now *time.Time) (*Reconciler, *fakeRuntime, *Credentials) {
	t.Helper()
	fake := newFakeRuntime()
	r := newTestReconciler(t, fake)
	r.Secrets = Secrets{Directory: t.TempDir()}
	credentials := credentialsStore(t, s, now)
	r.WAL = &WALStreams{Spool: t.TempDir(), Credentials: credentials, Now: func() time.Time { return *now }}
	return r, fake, credentials
}

func readWALCredential(t *testing.T, r *Reconciler) walCredentialFile {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(credentialDirectory(r.Secrets, "r-wal"), "credential.json"))
	if err != nil {
		return walCredentialFile{}
	}
	var file walCredentialFile
	if err := json.Unmarshal(data, &file); err != nil {
		t.Fatal(err)
	}
	return file
}

// A WAL stream starts with its spool bound writable and its credential's directory read-only.
func TestAWALStreamGetsItsSpoolAndItsCredential(t *testing.T) {
	s := newSealer(t)
	now := time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC)
	r, fake, credentials := walReconciler(t, s, &now)
	expires := now.Add(time.Hour)
	keep(t, credentials, "sha256:1", storageCredential(t, s, v1.StorageConsumerWAL, "policy-1", &expires))
	runReconciler(t, r)
	apply(t, r, "1", walReplica("policy-1"))
	eventually(t, "it runs", func() bool { return phaseOf(r, "r-wal") == v1.PhaseRunning })

	container, _ := fake.container("r-wal")
	want := []Mount{
		{Source: filepath.Join(r.WAL.Spool, "policy-1"), Destination: "/wal/queue", Volume: true},
		{Source: credentialDirectory(r.Secrets, "r-wal"), Destination: "/run/fastploy/storage", ReadOnly: true},
	}
	if len(container.create.Mounts) != len(want) || container.create.Mounts[0] != want[0] ||
		container.create.Mounts[1] != want[1] {
		t.Fatalf("mounts %+v, want %+v", container.create.Mounts, want)
	}
	file := readWALCredential(t, r)
	if file.AccessKeyID != "key-policy-1" || file.SecretAccessKey != storageSecret || file.SessionToken != "session-token" ||
		file.ExpiresAt == nil || !file.ExpiresAt.Equal(expires) || file.Bucket != "bucket" || !file.PathStyle {
		t.Fatalf("the credential file: %+v", file)
	}
}

// A renewed credential is written into the running stream, which is not replaced: it reads it on its next upload.
func TestARenewedWALCredentialIsWrittenWithoutARestart(t *testing.T) {
	s := newSealer(t)
	now := time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC)
	r, fake, credentials := walReconciler(t, s, &now)
	first := now.Add(time.Hour)
	keep(t, credentials, "sha256:1", storageCredential(t, s, v1.StorageConsumerWAL, "policy-1", &first))
	runReconciler(t, r)
	apply(t, r, "1", walReplica("policy-1"))
	eventually(t, "it runs", func() bool { return phaseOf(r, "r-wal") == v1.PhaseRunning })

	second := now.Add(3 * time.Hour)
	keep(t, credentials, "sha256:2", storageCredential(t, s, v1.StorageConsumerWAL, "policy-1", &second))
	eventually(t, "the renewed credential is written", func() bool {
		file := readWALCredential(t, r)
		return file.ExpiresAt != nil && file.ExpiresAt.Equal(second)
	})
	if fake.count("create r-wal") != 1 {
		t.Fatalf("the stream was replaced: %v", fake.called())
	}
}

// A stream the database moved away from drains: it is told so without a restart, and leaves the slot to the new one.
func TestADrainingWALStreamIsToldSoWithoutARestart(t *testing.T) {
	s := newSealer(t)
	now := time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC)
	r, fake, _ := walReconciler(t, s, &now)
	runReconciler(t, r)
	apply(t, r, "1", walReplica("policy-1"))
	eventually(t, "it runs", func() bool { return phaseOf(r, "r-wal") == v1.PhaseRunning })
	marker := filepath.Join(credentialDirectory(r.Secrets, "r-wal"), "draining")
	if _, err := os.Stat(marker); err == nil {
		t.Fatal("a running stream is told it drains")
	}
	draining := walReplica("policy-1")
	draining.State = v1.ReplicaDrain
	apply(t, r, "2", draining)
	eventually(t, "it is told it drains", func() bool { _, err := os.Stat(marker); return err == nil })
	if fake.count("create r-wal") != 1 {
		t.Fatalf("the stream was replaced: %v", fake.called())
	}
}

// A stream whose credential has not arrived starts anyway and keeps its WAL; the credential is written once it comes.
func TestAWALStreamStartsWithoutACredentialAndGetsItWhenItArrives(t *testing.T) {
	s := newSealer(t)
	now := time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC)
	r, _, credentials := walReconciler(t, s, &now)
	runReconciler(t, r)
	apply(t, r, "1", walReplica("policy-1"))
	eventually(t, "it runs", func() bool { return phaseOf(r, "r-wal") == v1.PhaseRunning })
	if file := readWALCredential(t, r); file.AccessKeyID != "" {
		t.Fatalf("a credential was written before one arrived: %+v", file)
	}
	expires := now.Add(time.Hour)
	keep(t, credentials, "sha256:1", storageCredential(t, s, v1.StorageConsumerWAL, "policy-1", &expires))
	eventually(t, "the credential is written", func() bool { return readWALCredential(t, r).AccessKeyID != "" })
}

// An expired credential is not written over the last one: the stream sees its expiry and keeps its WAL.
func TestAnExpiredWALCredentialIsNotWritten(t *testing.T) {
	s := newSealer(t)
	now := time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC)
	r, _, credentials := walReconciler(t, s, &now)
	secrets := r.Secrets
	if err := os.MkdirAll(credentialDirectory(secrets, "r-wal"), 0o755); err != nil {
		t.Fatal(err)
	}
	expired := now.Add(-time.Minute)
	keep(t, credentials, "sha256:1", storageCredential(t, s, v1.StorageConsumerWAL, "policy-1", &expired))
	written, err := r.WAL.Refresh(secrets, "r-wal", v1.WALStream{Policy: "policy-1"}, nil)
	if err != nil || written {
		t.Fatalf("an expired credential was written: %v %v", written, err)
	}
}

// A spool no stream names goes once it holds no WAL, or a week after its last write.
func TestASpoolWithoutItsStreamIsCollected(t *testing.T) {
	now := time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC)
	streams := &WALStreams{Spool: t.TempDir(), Now: func() time.Time { return now }}
	write := func(policy, name string, at time.Time) {
		path := filepath.Join(streams.Spool, policy, "1", name)
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte("wal"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(path, at, at); err != nil {
			t.Fatal(err)
		}
	}
	write("kept", "000000010000000000000003", now)
	write("empty", ".health", now)
	write("recent", "000000010000000000000003.partial", now.Add(-time.Hour))
	write("stale", "000000010000000000000003", now.Add(-8*24*time.Hour))
	streams.Collect(map[string]bool{"kept": true})
	for policy, want := range map[string]bool{"kept": true, "empty": false, "recent": true, "stale": false} {
		if _, err := os.Stat(filepath.Join(streams.Spool, policy)); (err == nil) != want {
			t.Fatalf("the spool %s: kept %v, want %v", policy, err == nil, want)
		}
	}
}

func TestTheDocumentRefusesAWALStreamThatIsNotABackupReplica(t *testing.T) {
	for name, replica := range map[string]v1.Replica{
		"a BACKUP Replica without a stream": func() v1.Replica { r := walReplica("policy-1"); r.WALStream = nil; return r }(),
		"an APP Replica with a stream":      func() v1.Replica { r := walReplica("policy-1"); r.Role = v1.RoleApp; return r }(),
		"a policy that cannot name a spool": walReplica("../policy"),
	} {
		if err := validateReplica(replica); err == nil {
			t.Fatalf("the document accepted %s", name)
		}
	}
	if err := validateReplica(walReplica("policy-1")); err != nil {
		t.Fatalf("a WAL stream was refused: %v", err)
	}
}
