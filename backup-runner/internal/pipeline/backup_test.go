// SPDX-License-Identifier: Apache-2.0

package pipeline_test

import (
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"testing"

	"github.com/google/uuid"

	"github.com/fastploy/fastploy/backup-runner/internal/blob"
	"github.com/fastploy/fastploy/backup-runner/internal/blob/blobtest"
	"github.com/fastploy/fastploy/backup-runner/internal/cryptostream"
	"github.com/fastploy/fastploy/backup-runner/internal/pipeline"
)

func TestBackupStreamsACommandDirectlyIntoEncryptedStorage(t *testing.T) {
	t.Parallel()

	backend := blobtest.New()
	store, err := blob.NewStore(backend, blob.Options{PartSize: 32, MaxPartsPerObject: 2})
	if err != nil {
		t.Fatalf("create store: %v", err)
	}
	artifactID := uuid.MustParse("89f1d4fc-7ce9-45f0-9e21-2ee9609a7d42")
	key := "organizations/org-a/backups/run-a.data"
	source := "database-native-stream-without-a-staging-file"

	result, err := pipeline.Backup(context.Background(), pipeline.BackupInput{
		ArtifactID:  artifactID,
		Command:     pipeline.Command{Binary: "/bin/sh", Args: []string{"-c", "printf %s \"$BACKUP_TEST_DATA\""}, Env: []string{"BACKUP_TEST_DATA=" + source}},
		ObjectKey:   key,
		RecoveryKey: "organization-recovery-key",
		Store:       store,
	})
	if err != nil {
		t.Fatalf("run backup: %v", err)
	}
	if result.StoredBytes <= int64(len(source)) {
		t.Fatalf("encrypted stored bytes = %d, expected format overhead", result.StoredBytes)
	}
	if result.RawBytes != int64(len(source)) {
		t.Fatalf("raw bytes = %d, want %d", result.RawBytes, len(source))
	}

	encrypted, err := store.Open(context.Background(), key)
	if err != nil {
		t.Fatalf("open encrypted artifact: %v", err)
	}
	decrypted, err := cryptostream.NewReader(encrypted, "organization-recovery-key", artifactID)
	if err != nil {
		t.Fatalf("open encrypted stream: %v", err)
	}
	restored, err := io.ReadAll(decrypted)
	_ = encrypted.Close()
	if err != nil {
		t.Fatalf("read decrypted stream: %v", err)
	}
	if string(restored) != source {
		t.Fatalf("restored %q, want %q", restored, source)
	}
}

func TestBackupReportsStorageFailureWhenUploadCancelsDatabaseCommand(t *testing.T) {
	t.Parallel()

	backend := blobtest.New()
	backend.BeginErr = errors.New("storage endpoint unavailable")
	store, err := blob.NewStore(backend, blob.Options{PartSize: 32})
	if err != nil {
		t.Fatalf("create store: %v", err)
	}

	_, err = pipeline.Backup(context.Background(), pipeline.BackupInput{
		ArtifactID:  uuid.MustParse("a1ec51f4-d025-42de-a3af-402f1c6fb9f2"),
		Command:     pipeline.Command{Binary: "/bin/sh", Args: []string{"-c", "while :; do printf 'database-stream'; done"}},
		ObjectKey:   "organizations/org-a/backups/storage-failure.data",
		RecoveryKey: "organization-recovery-key",
		Store:       store,
	})
	if !errors.Is(err, pipeline.ErrStorageFailed) {
		t.Fatalf("error = %v, want storage failure", err)
	}
	if errors.Is(err, pipeline.ErrCommandFailed) && !errors.Is(err, pipeline.ErrCommandCanceled) {
		t.Fatalf("error = %v, upload cancellation was reported as an independent command failure", err)
	}
}

func TestBackupReportsACommandThatCannotStart(t *testing.T) {
	t.Parallel()

	backend := blobtest.New()
	store, err := blob.NewStore(backend, blob.Options{PartSize: 32})
	if err != nil {
		t.Fatalf("create store: %v", err)
	}

	_, err = pipeline.Backup(context.Background(), pipeline.BackupInput{
		ArtifactID:  uuid.MustParse("a1ec51f4-d025-42de-a3af-402f1c6fb9f2"),
		Command:     pipeline.Command{Binary: filepath.Join(t.TempDir(), "missing-database-command")},
		ObjectKey:   "organizations/org-a/backups/storage-failure.data",
		RecoveryKey: "organization-recovery-key",
		Store:       store,
	})
	if !errors.Is(err, pipeline.ErrCommandFailed) || errors.Is(err, pipeline.ErrStorageFailed) {
		t.Fatalf("error = %v, want the command's failure and not the storage's", err)
	}
	if keys := backend.Keys(); len(keys) != 0 {
		t.Fatalf("a Backup that never started left objects: %v", keys)
	}
}

func TestRestoreStreamsEncryptedStorageDirectlyIntoACommand(t *testing.T) {
	t.Parallel()

	backend := blobtest.New()
	store, err := blob.NewStore(backend, blob.Options{PartSize: 32, MaxPartsPerObject: 2})
	if err != nil {
		t.Fatalf("create store: %v", err)
	}
	artifactID := uuid.MustParse("675fa977-a1ba-4808-a1ed-6bc92cd245ed")
	key := "organizations/org-a/backups/run-restore.data"
	source := "database-restore-stream-without-control-plane-bytes"

	if _, err := pipeline.Backup(context.Background(), pipeline.BackupInput{
		ArtifactID: artifactID,
		Command:    pipeline.Command{Binary: "/bin/sh", Args: []string{"-c", "printf %s \"$BACKUP_TEST_DATA\""}, Env: []string{"BACKUP_TEST_DATA=" + source}},
		ObjectKey:  key, RecoveryKey: "organization-recovery-key", Store: store, Codec: pipeline.CodecZstd,
	}); err != nil {
		t.Fatalf("prepare backup: %v", err)
	}

	restorePath := filepath.Join(t.TempDir(), "restored.data")
	if err := pipeline.Restore(context.Background(), pipeline.RestoreInput{
		ArtifactID: artifactID,
		Command:    pipeline.Command{Binary: "/bin/sh", Args: []string{"-c", "cat > \"$RESTORE_TEST_PATH\""}, Env: []string{"RESTORE_TEST_PATH=" + restorePath}},
		ObjectKey:  key, RecoveryKey: "organization-recovery-key", Store: store, Codec: pipeline.CodecZstd,
	}); err != nil {
		t.Fatalf("restore backup: %v", err)
	}
	restored, err := os.ReadFile(restorePath)
	if err != nil {
		t.Fatalf("read restore output: %v", err)
	}
	if string(restored) != source {
		t.Fatalf("restored %q, want %q", restored, source)
	}
}
