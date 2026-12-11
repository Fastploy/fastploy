package runtime

import (
	"context"
	"encoding/base64"
	"errors"
	"os"
	"strings"
	"testing"
	"time"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

const storageSecret = "storage-secret-0001"

func storageCredential(t *testing.T, s *sealer, consumer, subject string, expiresAt *time.Time) v1.StorageCredential {
	t.Helper()
	token := "session-token"
	plain, err := v1.Encode(v1.StorageKey{AccessKeyID: "key-" + subject, SecretAccessKey: storageSecret,
		SessionToken: &token})
	if err != nil {
		t.Fatal(err)
	}
	hash := s.sealBytes(t, plain)
	credential := v1.StorageCredential{ID: "id-" + subject, Consumer: consumer, Subject: subject, Bucket: "bucket",
		Endpoint: "https://storage.example.com", Region: "auto", PathStyle: true,
		Prefix:    "organizations/org/computes/compute/" + strings.ToLower(consumer) + "/",
		SealedKey: base64.StdEncoding.EncodeToString(s.served[hash])}
	if expiresAt != nil {
		formatted := expiresAt.UTC().Format(time.RFC3339)
		credential.ExpiresAt = &formatted
	}
	return credential
}

func credentialsStore(t *testing.T, s *sealer, now *time.Time) *Credentials {
	t.Helper()
	return &Credentials{Directory: t.TempDir(), Open: s.artifacts(t).Open, Now: func() time.Time { return *now }}
}

func keep(t *testing.T, store *Credentials, revision string, credentials ...v1.StorageCredential) {
	t.Helper()
	outcome := store.Execute(context.Background(), v1.Work{Revision: &revision},
		&v1.StorageCredentials{Credentials: credentials})
	if outcome.State != v1.ResultSucceeded {
		t.Fatalf("the document was refused: %s", outcome.Error)
	}
}

func TestCredentialsAreKeptSealedAndOpenedWhenAConsumerAsks(t *testing.T) {
	s := newSealer(t)
	now := time.Date(2026, 12, 7, 12, 0, 0, 0, time.UTC)
	store := credentialsStore(t, s, &now)
	expires := now.Add(72 * time.Hour)
	keep(t, store, "sha256:1", storageCredential(t, s, v1.StorageConsumerRegistry, "registry", &expires),
		storageCredential(t, s, v1.StorageConsumerWAL, "policy-1", nil))

	info, err := os.Stat(store.Path())
	if err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("the kept document: %v %v", info, err)
	}
	if kept, _ := os.ReadFile(store.Path()); strings.Contains(string(kept), storageSecret) {
		t.Fatal("the document on disk holds a key in plain text")
	}
	registry, err := store.Credential(v1.StorageConsumerRegistry, "registry")
	if err != nil || registry.Key.SecretAccessKey != storageSecret || !registry.ExpiresAt.Equal(expires) ||
		registry.Prefix != "organizations/org/computes/compute/registry/" {
		t.Fatalf("the registry's credential: %+v %v", registry, err)
	}
	// A bucket's own key never expires.
	now = now.Add(365 * 24 * time.Hour)
	if wal, err := store.Credential(v1.StorageConsumerWAL, "policy-1"); err != nil || !wal.ExpiresAt.IsZero() {
		t.Fatalf("the WAL stream's credential: %+v %v", wal, err)
	}
	if _, err := store.Credential(v1.StorageConsumerWAL, "policy-2"); err == nil {
		t.Fatal("a credential this Server does not hold was found")
	}
}

func TestAnExpiredCredentialIsRefusedWithASentenceThatNamesIt(t *testing.T) {
	s := newSealer(t)
	now := time.Date(2026, 12, 7, 12, 0, 0, 0, time.UTC)
	store := credentialsStore(t, s, &now)
	expires := now.Add(72 * time.Hour)
	keep(t, store, "sha256:1", storageCredential(t, s, v1.StorageConsumerRegistry, "registry", &expires),
		storageCredential(t, s, v1.StorageConsumerWAL, "policy-1", &expires))

	// The control plane stayed away longer than the credential's life.
	now = expires
	_, err := store.Credential(v1.StorageConsumerRegistry, "registry")
	var expired *ExpiredCredentialError
	if !errors.As(err, &expired) {
		t.Fatalf("an expired credential was handed out: %v", err)
	}
	want := "The image registry's storage credential expired at 2026-12-10T12:00:00Z and no new one has arrived: " +
		"Fastploy's control plane has not reached this Server since. It sends a new one once it does."
	if err.Error() != want {
		t.Fatalf("the sentence %q", err)
	}
	_, err = store.Credential(v1.StorageConsumerWAL, "policy-1")
	if err == nil || !strings.Contains(err.Error(), "WAL stream of Continuous PostgreSQL policy policy-1 expired") {
		t.Fatalf("the WAL stream's sentence %v", err)
	}
}

func TestAWALStreamWaitsForAFreshCredentialAndGoesOnOnceItArrives(t *testing.T) {
	s := newSealer(t)
	now := time.Date(2026, 12, 7, 12, 0, 0, 0, time.UTC)
	store := credentialsStore(t, s, &now)
	expired := now.Add(-time.Minute)
	keep(t, store, "sha256:1", storageCredential(t, s, v1.StorageConsumerWAL, "policy-1", &expired))

	got := make(chan StorageCredential, 1)
	failed := make(chan error, 1)
	go func() {
		credential, err := store.Wait(context.Background(), v1.StorageConsumerWAL, "policy-1")
		if err != nil {
			failed <- err
			return
		}
		got <- credential
	}()
	select {
	case credential := <-got:
		t.Fatalf("an expired credential was handed out: %+v", credential)
	case err := <-failed:
		t.Fatal(err)
	case <-time.After(50 * time.Millisecond):
	}
	fresh := now.Add(72 * time.Hour)
	keep(t, store, "sha256:2", storageCredential(t, s, v1.StorageConsumerWAL, "policy-1", &fresh))
	select {
	case credential := <-got:
		if !credential.ExpiresAt.Equal(fresh) {
			t.Fatalf("the credential %+v", credential)
		}
	case err := <-failed:
		t.Fatal(err)
	case <-time.After(5 * time.Second):
		t.Fatal("the fresh credential did not reach the waiting stream")
	}

	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := store.Wait(ctx, v1.StorageConsumerRegistry, "registry"); !errors.Is(err, context.Canceled) {
		t.Fatalf("a cancelled wait: %v", err)
	}
}

func TestADocumentWhoseKeysThisServerCannotOpenIsRefused(t *testing.T) {
	s, other := newSealer(t), newSealer(t)
	now := time.Now()
	store := credentialsStore(t, s, &now)
	revision := "sha256:1"
	for name, credentials := range map[string][]v1.StorageCredential{
		"sealed to another Server": {storageCredential(t, other, v1.StorageConsumerRegistry, "registry", nil)},
		"twice for one consumer": {storageCredential(t, s, v1.StorageConsumerWAL, "p", nil),
			storageCredential(t, s, v1.StorageConsumerWAL, "p", nil)},
		"for an unknown consumer": {storageCredential(t, s, "ETCD", "etcd", nil)},
	} {
		outcome := store.Execute(context.Background(), v1.Work{Revision: &revision},
			&v1.StorageCredentials{Credentials: credentials})
		if outcome.State != v1.ResultFailed {
			t.Errorf("%s: kept", name)
		}
	}
	if _, err := os.Stat(store.Path()); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("a refused document was kept")
	}
}
