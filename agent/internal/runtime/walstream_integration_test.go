//go:build integration

package runtime

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

// TestAWALStreamWritesItsSpoolAndReadsARenewedCredential runs a WAL stream's container on the real containerd as an
// unprivileged user, as the backup runner runs: it writes WAL into its spool, which outlives the container, and reads
// its storage credential, which the Agent renews in place without making the container again.
func TestAWALStreamWritesItsSpoolAndReadsARenewedCredential(t *testing.T) {
	s := newSealer(t)
	now := time.Now().UTC().Truncate(time.Second)
	r := realReconciler(t, Store{Directory: t.TempDir()})
	r.Secrets = Secrets{Directory: filepath.Join(t.TempDir(), "secrets")}
	credentials := credentialsStore(t, s, &now)
	r.WAL = &WALStreams{Spool: filepath.Join(t.TempDir(), "wal"), Credentials: credentials}
	first := now.Add(time.Hour)
	keep(t, credentials, "sha256:1", storageCredential(t, s, v1.StorageConsumerWAL, "policy-1", &first))
	runReconciler(t, r)

	replica := shellReplica("it-wal", `mkdir -p /wal/queue/1 && echo segment > /wal/queue/1/000000010000000000000003 && `+
		`while true; do cat /run/fastploy/storage/credential.json > /wal/queue/seen; sleep 0.2; done`)
	replica.Role, replica.WALStream = v1.RoleBackup, &v1.WALStream{Policy: "policy-1"}
	replica.Spec.User = &v1.ContainerUser{UID: 65532, GID: 65532}
	replica.Spec.StopSignal = new("SIGKILL")
	revision := "1"
	if outcome := r.Execute(context.Background(), v1.Work{Revision: &revision},
		&v1.WorkloadsDesired{Replicas: []v1.Replica{replica}}); outcome.State != v1.ResultSucceeded {
		t.Fatalf("outcome %+v", outcome)
	}
	spool := filepath.Join(r.WAL.Spool, "policy-1")
	seen := func() walCredentialFile {
		data, err := os.ReadFile(filepath.Join(spool, "seen"))
		var file walCredentialFile
		if err != nil || json.Unmarshal(data, &file) != nil {
			return walCredentialFile{}
		}
		return file
	}
	within(t, 2*time.Minute, "the stream reads its credential", func() bool {
		return seen().ExpiresAt != nil && seen().ExpiresAt.Equal(first)
	})
	if data, err := os.ReadFile(filepath.Join(spool, "1", "000000010000000000000003")); err != nil ||
		strings.TrimSpace(string(data)) != "segment" {
		t.Fatalf("the stream's WAL is not in its spool on the Server: %q %v", data, err)
	}
	if code, out := execOutput(t, r, "it-wal", "sh", "-c", "echo x > /run/fastploy/storage/credential.json"); code == 0 {
		t.Fatalf("the stream could write its credential: %q", out)
	}

	second := now.Add(3 * time.Hour)
	keep(t, credentials, "sha256:2", storageCredential(t, s, v1.StorageConsumerWAL, "policy-1", &second))
	within(t, time.Minute, "the stream reads the renewed credential", func() bool {
		return seen().ExpiresAt != nil && seen().ExpiresAt.Equal(second)
	})
	if restarts := statusOf(r, "it-wal").Restarts; restarts != 0 {
		t.Fatalf("the stream restarted %d times for its credential", restarts)
	}

	revision = "2"
	if outcome := r.Execute(context.Background(), v1.Work{Revision: &revision}, &v1.WorkloadsDesired{}); outcome.State != v1.ResultSucceeded {
		t.Fatalf("outcome %+v", outcome)
	}
	within(t, 30*time.Second, "the stream is gone", func() bool {
		containers, _ := integrationRuntime.List(context.Background())
		return len(containers) == 0
	})
	if _, err := os.Stat(filepath.Join(spool, "1", "000000010000000000000003")); err != nil {
		t.Fatal("the WAL the stream did not upload went with its container")
	}
}
