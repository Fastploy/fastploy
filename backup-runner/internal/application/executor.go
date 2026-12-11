// SPDX-License-Identifier: Apache-2.0

package application

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/fastploy/fastploy/backup-runner/internal/blob"
	"github.com/fastploy/fastploy/backup-runner/internal/diskfull"
	"github.com/fastploy/fastploy/backup-runner/internal/engine"
	"github.com/fastploy/fastploy/backup-runner/internal/physicalpostgres"
	"github.com/fastploy/fastploy/backup-runner/internal/pipeline"
	"github.com/fastploy/fastploy/backup-runner/internal/run"
)

const (
	ResultVersion   = 1
	StatusCompleted = "COMPLETED"
)

type ErrorCode string

const (
	ErrorInvalidRunSpec  ErrorCode = "INVALID_RUN_SPEC"
	ErrorDatabaseCommand ErrorCode = "DATABASE_COMMAND_FAILED"
	ErrorStorage         ErrorCode = "STORAGE_FAILED"
	ErrorInternal        ErrorCode = "INTERNAL_ERROR"
	// ErrorVolumeRead is a Volume's file that could not be read, or one a Volume Backup cannot keep.
	ErrorVolumeRead ErrorCode = "VOLUME_READ_FAILED"
	// ErrorVolumeUnsupported is a Volume holding a socket, a pipe or a device, which a Volume Backup cannot keep.
	ErrorVolumeUnsupported ErrorCode = "VOLUME_FILE_UNSUPPORTED"
	// ErrorVolumeMismatch is a Volume Backup whose files are not those its manifest lists.
	ErrorVolumeMismatch ErrorCode = "VOLUME_MANIFEST_MISMATCH"
	// ErrorWALGap is a WAL stream whose database removed WAL it had not received: the control plane starts the
	// policy's next WAL generation.
	ErrorWALGap ErrorCode = "WAL_GAP"
	// ErrorWALNotArchived is a restore to the latest data whose database's WAL up to where it stopped never reached
	// the archive: it restores nothing rather than leave commits out.
	ErrorWALNotArchived ErrorCode = "WAL_NOT_ARCHIVED"
	// ErrorDiskFull is a disk without room: the Volume a restore writes, the database's own or the runner's.
	ErrorDiskFull ErrorCode = "DISK_FULL"
	// ErrorWALArchiveHole is a restore or a Test restore that needs WAL past a segment its archive lost.
	ErrorWALArchiveHole ErrorCode = "WAL_ARCHIVE_HOLE"
)

type ExecutionError struct {
	Code  ErrorCode
	cause error
}

func (e *ExecutionError) Error() string {
	return fmt.Sprintf("backup operation failed (%s)", e.Code)
}

func (e *ExecutionError) Unwrap() error { return e.cause }

type Result struct {
	Version         int        `json:"version"`
	Action          run.Action `json:"action"`
	Status          string     `json:"status"`
	RunID           string     `json:"runId"`
	ArtifactID      string     `json:"artifactId"`
	ObjectKey       string     `json:"objectKey,omitempty"`
	MetadataKey     string     `json:"metadataObjectKey,omitempty"`
	StoredBytes     int64      `json:"storedBytes,omitempty"`
	RawBytes        int64      `json:"rawBytes,omitempty"`
	DurationMS      int64      `json:"durationMs"`
	SHA256          string     `json:"sha256,omitempty"`
	ObjectCount     int        `json:"objectCount,omitempty"`
	RestoreVerified bool       `json:"restoreVerified,omitempty"`
	// RestoredSize is the size of what was restored, or of what a Volume's or a physical Backup restores to.
	RestoredSize int64 `json:"restoredSizeBytes,omitempty"`
	// ExcessBytes is what a Volume Backup's files take beyond the Volume they came from (volumearchive.Summary).
	ExcessBytes int64    `json:"excessBytes,omitempty"`
	TableCount  int      `json:"tableCount,omitempty"`
	FileCount   int      `json:"fileCount,omitempty"`
	SchemaCount int      `json:"schemaCount,omitempty"`
	Extensions  []string `json:"extensions,omitempty"`
	ManifestKey string   `json:"manifestObjectKey,omitempty"`
	TimelineID  string   `json:"timelineId,omitempty"`
	WalStart    string   `json:"walStart,omitempty"`
	WalEnd      string   `json:"walEnd,omitempty"`
	// RecoveredLSN is where a physical restore's replay ended, and RecoveredAt the time of the last transaction it
	// replayed: the point the restored database holds.
	RecoveredLSN string     `json:"recoveredLsn,omitempty"`
	RecoveredAt  *time.Time `json:"recoveredAt,omitempty"`
	// CompleteUntil is the time until which a restored physical database holds every commit.
	CompleteUntil *time.Time `json:"completeUntil,omitempty"`
	// StoppedLSN is where the database stopped, for a restore to the latest data that replayed to there.
	StoppedLSN  string    `json:"stoppedLsn,omitempty"`
	CompletedAt time.Time `json:"completedAt"`
}

type Executor struct {
	Backend blob.Backend
	// ParentBackend reads an incremental physical backup's parent manifest (run.Physical.ParentStorage).
	ParentBackend blob.Backend
	// WALBackend is the storage of a WAL stream, which signs with the credential the Agent keeps in a file rather
	// than one in its spec.
	WALBackend               physicalpostgres.BackendFactory
	ToolRoot                 string
	TempRoot                 string
	Now                      func() time.Time
	DatabaseReadinessTimeout time.Duration
	DatabaseReadinessRetry   time.Duration
}

func (e Executor) Execute(ctx context.Context, spec run.Spec) (result Result, err error) {
	startedAt := time.Now()
	if err := spec.Validate(); err != nil {
		return Result{}, &ExecutionError{Code: ErrorInvalidRunSpec, cause: err}
	}
	if spec.Action == run.ActionWALStream {
		return e.streamWAL(ctx, spec, startedAt)
	}
	if e.Backend == nil {
		return Result{}, &ExecutionError{Code: ErrorInternal, cause: errors.New("storage backend is required")}
	}
	if e.Now == nil {
		e.Now = time.Now
	}
	store, err := blob.NewStore(e.Backend, blob.Options{})
	if err != nil {
		return Result{}, &ExecutionError{Code: ErrorInternal, cause: err}
	}

	result = Result{
		Version:    ResultVersion,
		Action:     spec.Action,
		Status:     StatusCompleted,
		RunID:      spec.RunID,
		ArtifactID: spec.ArtifactID,
	}
	// A Backup completes when its metadata is committed (commitMetadata); anything else when it ends.
	defer func() {
		result.DurationMS = time.Since(startedAt).Milliseconds()
		if err == nil && result.CompletedAt.IsZero() {
			result.CompletedAt = e.Now().UTC()
		}
	}()
	if spec.Engine == run.EngineVolume {
		return e.volume(ctx, spec, store, result)
	}
	// Physical restore reads only object storage and must remain usable when the
	// protected PostgreSQL instance is unavailable or destroyed.
	if spec.Action != run.ActionPhysicalRestore {
		if err := waitForDatabase(
			ctx,
			spec.Database.Host,
			spec.Database.Port,
			readinessProbe(spec.Action, spec.Engine, spec.Database.Username, spec.Database.Name),
			e.DatabaseReadinessTimeout,
			e.DatabaseReadinessRetry,
		); err != nil {
			return Result{}, &ExecutionError{Code: ErrorDatabaseCommand, cause: err}
		}
	}
	if spec.Action == run.ActionPhysicalBackup {
		var parent *blob.Store
		if e.ParentBackend != nil {
			if parent, err = blob.NewStore(e.ParentBackend, blob.Options{}); err != nil {
				return Result{}, &ExecutionError{Code: ErrorInternal, cause: err}
			}
		}
		extensions, extensionsErr := e.postgresExtensions(ctx, spec.Database)
		if extensionsErr != nil {
			return Result{}, &ExecutionError{Code: ErrorDatabaseCommand, cause: extensionsErr}
		}
		result.Extensions = extensions
		physicalResult, physicalErr := physicalpostgres.Backup(ctx, spec, store, parent, e.ToolRoot, e.TempRoot)
		if physicalErr != nil {
			return Result{}, executionError(physicalErr)
		}
		result.ObjectKey = spec.ObjectKey
		result.MetadataKey = metadataObjectKey(spec.ObjectKey)
		result.StoredBytes = physicalResult.StoredBytes
		result.RawBytes = physicalResult.RawBytes
		result.RestoredSize = physicalResult.DatabaseBytes
		result.SHA256 = physicalResult.SHA256
		result.ObjectCount = physicalResult.ObjectCount
		result.ManifestKey = physicalResult.ManifestObjectKey
		result.TimelineID = physicalResult.TimelineID
		result.WalStart = physicalResult.WalStart
		result.WalEnd = physicalResult.WalEnd
		if err := e.commitMetadata(ctx, spec, &result, pipeline.CodecZstd); err != nil {
			cleanupCtx := context.WithoutCancel(ctx)
			_ = store.Delete(cleanupCtx, spec.ObjectKey)
			_ = store.Delete(cleanupCtx, physicalResult.ManifestObjectKey)
			_ = e.Backend.DeleteObjects(cleanupCtx, []string{result.MetadataKey})
			return Result{}, &ExecutionError{Code: ErrorStorage, cause: err}
		}
		return result, nil
	}
	if spec.Action == run.ActionPhysicalRestore {
		return e.physicalRestore(ctx, spec, store, result)
	}
	plan, err := engine.Build(e.TempRoot, e.ToolRoot, spec.Action, spec.Engine, spec.Database)
	if err != nil {
		return Result{}, &ExecutionError{Code: ErrorInvalidRunSpec, cause: err}
	}
	defer plan.Cleanup()
	if spec.Action == run.ActionBackup {
		extensions, extensionsErr := engine.CollectExtensions(ctx, plan.ExtensionsCommand)
		if extensionsErr != nil {
			return Result{}, &ExecutionError{Code: ErrorDatabaseCommand, cause: extensionsErr}
		}
		result.Extensions = extensions
		backupResult, backupErr := pipeline.Backup(ctx, pipeline.BackupInput{
			ArtifactID: spec.ArtifactUUID(), Codec: plan.Codec, Command: plan.Command,
			ObjectKey: spec.ObjectKey, RecoveryKey: spec.RecoveryKey, Store: store,
		})
		if backupErr != nil {
			return Result{}, executionError(backupErr)
		}
		result.ObjectKey = spec.ObjectKey
		result.MetadataKey = metadataObjectKey(spec.ObjectKey)
		result.StoredBytes = backupResult.StoredBytes
		result.RawBytes = backupResult.RawBytes
		result.SHA256 = backupResult.SHA256
		result.ObjectCount = backupResult.Objects
		if err := e.commitMetadata(ctx, spec, &result, plan.Codec); err != nil {
			cleanupCtx := context.WithoutCancel(ctx)
			_ = store.Delete(cleanupCtx, spec.ObjectKey)
			_ = e.Backend.DeleteObjects(cleanupCtx, []string{result.MetadataKey})
			return Result{}, &ExecutionError{Code: ErrorStorage, cause: err}
		}
		return result, nil
	}
	if spec.Action == run.ActionVerify {
		if err := whileRoom(ctx, spec.Volume.Path, func(ctx context.Context) error {
			return pipeline.Restore(ctx, pipeline.RestoreInput{
				ArtifactID: spec.ArtifactUUID(), Codec: plan.Codec, Command: plan.Command,
				ObjectKey: spec.ObjectKey, RecoveryKey: spec.RecoveryKey, Store: store,
			})
		}); err != nil {
			return Result{}, executionError(err)
		}
		result.RestoreVerified = true
		report, reportErr := engine.CollectRestoreReport(ctx, plan.ReportCommand)
		if reportErr != nil {
			return Result{}, &ExecutionError{Code: ErrorDatabaseCommand, cause: reportErr}
		}
		result.RestoredSize = report.RestoredSizeBytes
		result.TableCount = report.TableCount
		result.SchemaCount = report.SchemaCount
		extensions, extensionsErr := engine.CollectExtensions(ctx, plan.ExtensionsCommand)
		if extensionsErr != nil {
			return Result{}, &ExecutionError{Code: ErrorDatabaseCommand, cause: extensionsErr}
		}
		result.Extensions = extensions
		return result, nil
	}

	emptyDatabase := func(ctx context.Context) error {
		if spec.Engine == run.EngineMongoDB {
			if err := dropMongoDBDatabase(ctx, spec.Database); err != nil {
				return &ExecutionError{Code: ErrorDatabaseCommand, cause: err}
			}
			return nil
		}
		if err := engine.EmptyDatabase(ctx, plan.EmptyCommand); err != nil {
			return &ExecutionError{Code: ErrorDatabaseCommand, cause: err}
		}
		return nil
	}
	if err := pipeline.Restore(ctx, pipeline.RestoreInput{
		ArtifactID: spec.ArtifactUUID(), Codec: plan.Codec, Command: plan.Command,
		ObjectKey: spec.ObjectKey, RecoveryKey: spec.RecoveryKey, Store: store, Prepare: emptyDatabase,
	}); err != nil {
		return Result{}, executionError(err)
	}
	return result, nil
}

// postgresExtensions lists a PostgreSQL database's extensions, so a Test restore of a physical Backup is compared with
// them as a logical Backup's is.
func (e Executor) postgresExtensions(ctx context.Context, database run.Database) ([]string, error) {
	plan, err := engine.Build(e.TempRoot, e.ToolRoot, run.ActionVerify, run.EnginePostgreSQL, database)
	if err != nil {
		return nil, err
	}
	defer plan.Cleanup()
	return engine.CollectExtensions(ctx, plan.ExtensionsCommand)
}

// physicalRestore recovers a physical chain into the database's new Volume, or, for a Test restore, into a throwaway
// one, reporting on the recovered database as a logical Test restore does.
func (e Executor) physicalRestore(ctx context.Context, spec run.Spec, store *blob.Store, result Result) (Result, error) {
	var inspect physicalpostgres.Inspect
	if spec.PhysicalRestore.Verify {
		inspect = func(ctx context.Context, database run.Database) error {
			plan, err := engine.Build(e.TempRoot, e.ToolRoot, run.ActionVerify, run.EnginePostgreSQL, database)
			if err != nil {
				return err
			}
			defer plan.Cleanup()
			report, err := engine.CollectRestoreReport(ctx, plan.ReportCommand)
			if err != nil {
				return err
			}
			result.TableCount, result.SchemaCount = report.TableCount, report.SchemaCount
			result.Extensions, err = engine.CollectExtensions(ctx, plan.ExtensionsCommand)
			return err
		}
	}
	recovered, err := physicalpostgres.Restore(ctx, spec, store, e.ToolRoot, e.TempRoot, inspect)
	if err != nil {
		return Result{}, executionError(err)
	}
	result.RestoreVerified = true
	result.RestoredSize = recovered.RestoredSize
	result.RecoveredLSN = recovered.RecoveredLSN
	result.StoppedLSN = recovered.StoppedLSN
	result.TimelineID = recovered.RecoveredTimeline
	if !recovered.RecoveredAt.IsZero() {
		result.RecoveredAt = &recovered.RecoveredAt
	}
	if !recovered.CompleteUntil.IsZero() {
		result.CompleteUntil = &recovered.CompleteUntil
	}
	return result, nil
}

// streamWAL streams the database's WAL until the runner is stopped; it ends with a result only then.
func (e Executor) streamWAL(ctx context.Context, spec run.Spec, startedAt time.Time) (Result, error) {
	if e.WALBackend == nil {
		return Result{}, &ExecutionError{Code: ErrorInternal, cause: errors.New("WAL storage is required")}
	}
	if err := physicalpostgres.StreamWAL(ctx, spec, e.WALBackend, e.ToolRoot, e.TempRoot); err != nil {
		return Result{}, executionError(err)
	}
	if e.Now == nil {
		e.Now = time.Now
	}
	return Result{Version: ResultVersion, Action: spec.Action, Status: StatusCompleted, RunID: spec.RunID,
		ArtifactID: spec.ArtifactID, CompletedAt: e.Now().UTC(), DurationMS: time.Since(startedAt).Milliseconds()}, nil
}

type artifactMetadata struct {
	Version                   int        `json:"version"`
	OrganizationID            string     `json:"organizationId"`
	ComputeID                 string     `json:"computeId"`
	EnvironmentID             string     `json:"environmentId"`
	PolicyID                  string     `json:"policyId"`
	RunID                     string     `json:"runId"`
	ArtifactID                string     `json:"artifactId"`
	Engine                    run.Engine `json:"engine"`
	SourceVersion             string     `json:"sourceVersion"`
	SourceIdentityFingerprint string     `json:"sourceIdentityFingerprint,omitempty"`
	Codec                     string     `json:"codec"`
	ObjectKey                 string     `json:"objectKey"`
	StoredBytes               int64      `json:"storedBytes"`
	RawBytes                  int64      `json:"rawBytes"`
	SHA256                    string     `json:"sha256"`
	CompletedAt               time.Time  `json:"completedAt"`
	HMACSHA256                string     `json:"hmacSha256,omitempty"`
	Kind                      string     `json:"kind"`
	ManifestKey               string     `json:"manifestObjectKey,omitempty"`
	TimelineID                string     `json:"timelineId,omitempty"`
	WalStart                  string     `json:"walStart,omitempty"`
	WalEnd                    string     `json:"walEnd,omitempty"`
	ParentID                  string     `json:"parentArtifactId,omitempty"`
}

// commitMetadata stores the Backup's signed record, which completes it: the record and the result say it completed
// now.
func (e Executor) commitMetadata(ctx context.Context, spec run.Spec, result *Result, codec pipeline.Codec) error {
	result.CompletedAt = e.Now().UTC()
	metadata := artifactMetadata{
		Version: 1, OrganizationID: spec.OrganizationID, ComputeID: spec.ComputeID,
		EnvironmentID: spec.EnvironmentID, PolicyID: spec.PolicyID, RunID: spec.RunID,
		ArtifactID: spec.ArtifactID, Engine: spec.Engine, SourceVersion: spec.Database.Version,
		SourceIdentityFingerprint: spec.SourceIdentityFingerprint,
		Codec:                     string(codec), ObjectKey: spec.ObjectKey, StoredBytes: result.StoredBytes,
		RawBytes: result.RawBytes,
		SHA256:   result.SHA256, CompletedAt: result.CompletedAt,
		Kind: backupKind(spec), ManifestKey: result.ManifestKey, TimelineID: result.TimelineID,
		WalStart: result.WalStart, WalEnd: result.WalEnd,
	}
	if spec.Physical != nil {
		metadata.ParentID = spec.Physical.ParentArtifactID
	}
	unsigned, err := json.Marshal(metadata)
	if err != nil {
		return fmt.Errorf("marshal artifact metadata: %w", err)
	}
	mac := hmac.New(sha256.New, []byte(spec.RecoveryKey))
	_, _ = mac.Write(unsigned)
	metadata.HMACSHA256 = hex.EncodeToString(mac.Sum(nil))
	body, err := json.Marshal(metadata)
	if err != nil {
		return fmt.Errorf("marshal signed artifact metadata: %w", err)
	}
	if err := e.Backend.PutObject(ctx, metadataObjectKey(spec.ObjectKey), body, "application/json"); err != nil {
		return fmt.Errorf("commit artifact metadata: %w", err)
	}
	return nil
}

func backupKind(spec run.Spec) string {
	if spec.Engine == run.EngineVolume {
		return "VOLUME"
	}
	if spec.Physical == nil {
		return "DATABASE_LOGICAL"
	}
	return "POSTGRES_PHYSICAL_" + spec.Physical.Type
}

func metadataObjectKey(objectKey string) string { return objectKey + ".metadata.json" }

func executionError(err error) error {
	if failure := (*ExecutionError)(nil); errors.As(err, &failure) {
		return failure
	}
	if errors.Is(err, physicalpostgres.ErrWALGap) {
		return &ExecutionError{Code: ErrorWALGap, cause: err}
	}
	if errors.Is(err, physicalpostgres.ErrWALHole) {
		return &ExecutionError{Code: ErrorWALArchiveHole, cause: err}
	}
	if errors.Is(err, physicalpostgres.ErrStopNotArchived) {
		return &ExecutionError{Code: ErrorWALNotArchived, cause: err}
	}
	if diskfull.Is(err) {
		return &ExecutionError{Code: ErrorDiskFull, cause: err}
	}
	if errors.Is(err, pipeline.ErrStorageFailed) && errors.Is(err, pipeline.ErrCommandCanceled) {
		return &ExecutionError{Code: ErrorStorage, cause: err}
	}
	if errors.Is(err, pipeline.ErrCommandFailed) {
		return &ExecutionError{Code: ErrorDatabaseCommand, cause: err}
	}
	if errors.Is(err, pipeline.ErrStorageFailed) {
		return &ExecutionError{Code: ErrorStorage, cause: err}
	}
	return &ExecutionError{Code: ErrorStorage, cause: err}
}
