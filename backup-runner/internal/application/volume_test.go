// SPDX-License-Identifier: Apache-2.0

package application

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/fastploy/fastploy/backup-runner/internal/blob/blobtest"
	"github.com/fastploy/fastploy/backup-runner/internal/run"
)

func volumeSpec(action run.Action, path string) run.Spec {
	spec := testSpec()
	spec.Action, spec.Engine, spec.Database = action, run.EngineVolume, run.Database{}
	spec.Volume = &run.Volume{Path: path}
	return spec
}

func TestAVolumeBackupRestoresItsFilesChecked(t *testing.T) {
	source := t.TempDir()
	if err := os.MkdirAll(filepath.Join(source, "db"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(source, "db", "app.sqlite"), []byte("sqlite-pages"), 0o640); err != nil {
		t.Fatal(err)
	}
	backend := blobtest.New()
	executor := Executor{Backend: backend, TempRoot: t.TempDir()}
	result, err := executor.Execute(context.Background(), volumeSpec(run.ActionBackup, source))
	if err != nil {
		t.Fatal(err)
	}
	if result.Status != StatusCompleted || result.FileCount != 1 || result.RestoredSize != int64(len("sqlite-pages")) ||
		result.StoredBytes == 0 || result.SHA256 == "" || result.MetadataKey == "" {
		t.Fatalf("unexpected backup result: %+v", result)
	}

	target := t.TempDir()
	restored, err := executor.Execute(context.Background(), volumeSpec(run.ActionRestore, target))
	if err != nil || !restored.RestoreVerified || restored.FileCount != 1 ||
		restored.RestoredSize != int64(len("sqlite-pages")) {
		t.Fatalf("restore: %+v %v", restored, err)
	}
	content, err := os.ReadFile(filepath.Join(target, "db", "app.sqlite"))
	if err != nil || string(content) != "sqlite-pages" {
		t.Fatalf("restored content %q %v", content, err)
	}
}

func TestAVolumeBackupOfAnUnreadableVolumeLeavesNothingStored(t *testing.T) {
	backend := blobtest.New()
	executor := Executor{Backend: backend, TempRoot: t.TempDir()}
	_, err := executor.Execute(context.Background(), volumeSpec(run.ActionBackup, filepath.Join(t.TempDir(), "missing")))
	var executionErr *ExecutionError
	if !errors.As(err, &executionErr) || executionErr.Code != ErrorVolumeRead {
		t.Fatalf("expected %s, got %v", ErrorVolumeRead, err)
	}
	if keys := backend.Keys(); len(keys) != 0 {
		t.Fatalf("a failed Volume Backup left objects: %v", keys)
	}
}
