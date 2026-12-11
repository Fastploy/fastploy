// SPDX-License-Identifier: Apache-2.0

package application

import (
	"context"
	"errors"
	"io"

	"github.com/fastploy/fastploy/backup-runner/internal/blob"
	"github.com/fastploy/fastploy/backup-runner/internal/diskfull"
	"github.com/fastploy/fastploy/backup-runner/internal/pipeline"
	"github.com/fastploy/fastploy/backup-runner/internal/run"
	"github.com/fastploy/fastploy/backup-runner/internal/volumearchive"
)

// volume runs the volume engine: a Backup archives the snapshot at the spec's path with its manifest,
// compressed with zstd and encrypted as every Backup is; a restore writes the archive into the new Volume at the path,
// checking every file against the manifest. A Test restore is a restore into a throwaway Volume.
func (e Executor) volume(ctx context.Context, spec run.Spec, store *blob.Store, result Result) (Result, error) {
	stream := pipeline.StreamInput{ArtifactID: spec.ArtifactUUID(), Codec: pipeline.CodecZstd,
		ObjectKey: spec.ObjectKey, RecoveryKey: spec.RecoveryKey, Store: store}
	var summary volumearchive.Summary
	if spec.Action == run.ActionBackup {
		stored, err := pipeline.BackupStream(ctx, stream, func(ctx context.Context, w io.Writer) error {
			var err error
			summary, err = volumearchive.Write(ctx, spec.Volume.Path, w)
			return err
		})
		if err != nil {
			return Result{}, volumeError(err)
		}
		result.ObjectKey, result.MetadataKey = spec.ObjectKey, metadataObjectKey(spec.ObjectKey)
		result.StoredBytes, result.RawBytes = stored.StoredBytes, stored.RawBytes
		result.SHA256, result.ObjectCount = stored.SHA256, stored.Objects
		result.FileCount, result.RestoredSize = summary.Files, summary.Bytes
		result.ExcessBytes = summary.Excess
		if err := e.commitMetadata(ctx, spec, &result, pipeline.CodecZstd); err != nil {
			cleanup := context.WithoutCancel(ctx)
			_ = store.Delete(cleanup, spec.ObjectKey)
			_ = e.Backend.DeleteObjects(cleanup, []string{result.MetadataKey})
			return Result{}, &ExecutionError{Code: ErrorStorage, cause: err}
		}
		return result, nil
	}
	err := pipeline.RestoreStream(ctx, stream, func(ctx context.Context, r io.Reader) error {
		var err error
		summary, err = volumearchive.Extract(ctx, r, spec.Volume.Path)
		return err
	})
	if err != nil {
		return Result{}, volumeError(err)
	}
	result.RestoreVerified, result.FileCount, result.RestoredSize = true, summary.Files, summary.Bytes
	return result, nil
}

// volumeError names what failed: a disk without room, the storage, the Volume's files, or an archive not as its manifest lists.
func volumeError(err error) error {
	switch {
	case diskfull.Is(err):
		return &ExecutionError{Code: ErrorDiskFull, cause: err}
	case errors.Is(err, volumearchive.ErrUnsupported):
		return &ExecutionError{Code: ErrorVolumeUnsupported, cause: err}
	case errors.Is(err, volumearchive.ErrMismatch):
		return &ExecutionError{Code: ErrorVolumeMismatch, cause: err}
	case errors.Is(err, pipeline.ErrStorageFailed):
		return &ExecutionError{Code: ErrorStorage, cause: err}
	case errors.Is(err, pipeline.ErrSourceFailed):
		return &ExecutionError{Code: ErrorVolumeRead, cause: err}
	}
	return &ExecutionError{Code: ErrorStorage, cause: err}
}
