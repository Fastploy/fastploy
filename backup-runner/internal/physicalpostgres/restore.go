// SPDX-License-Identifier: Apache-2.0
// PostgreSQL-native physical chain restoration adapted from Databasus.

package physicalpostgres

import (
	"archive/tar"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/klauspost/compress/zstd"

	"github.com/fastploy/fastploy/backup-runner/internal/blob"
	"github.com/fastploy/fastploy/backup-runner/internal/cryptostream"
	"github.com/fastploy/fastploy/backup-runner/internal/diskfull"
	"github.com/fastploy/fastploy/backup-runner/internal/run"
)

// RestoreResult is what a physical restore recovered: the size of its files, where its replay ended, the timeline it
// then continues on, the time of the last transaction it replayed (zero when it replayed none), and, for a restore
// to the latest data, where the database stopped (empty when it replayed to the newest WAL in the archive).
type RestoreResult struct {
	RestoredSize      int64
	RecoveredLSN      string
	RecoveredTimeline string
	RecoveredAt       time.Time
	StoppedLSN        string
}

// Inspect looks at the recovered database while it runs, reachable at database (a Test restore's report).
type Inspect func(ctx context.Context, database run.Database) error

// Restore rebuilds the database from its chain of base backups, then recovers it with PostgreSQL from the runner's
// own tools: it replays the policy's WAL up to the recovery target, or to its end, promotes, and stops cleanly. The
// database's new Volume then holds a database that starts as any other, with nothing left of the restore in it.
// A Test restore (Verify) does the same in a directory of its own and calls inspect while the database runs.
func Restore(ctx context.Context, spec run.Spec, store *blob.Store, toolRoot, tempRoot string, inspect Inspect) (RestoreResult, error) {
	if spec.PhysicalRestore == nil || spec.Action != run.ActionPhysicalRestore {
		return RestoreResult{}, errors.New("physical PostgreSQL restore configuration is required")
	}
	major, err := postgresMajor(spec.Database.Version)
	if err != nil || (major < 17 || major > 19) {
		return RestoreResult{}, fmt.Errorf("unsupported physical PostgreSQL version: %s", spec.Database.Version)
	}
	workDir, err := os.MkdirTemp(tempRoot, "fastploy-physical-restore-")
	if err != nil {
		return RestoreResult{}, fmt.Errorf("create physical restore workspace: %w", err)
	}
	defer os.RemoveAll(workDir)
	root := filepath.Join(workDir, "volume")
	if spec.Volume != nil {
		root = spec.Volume.Path
	}
	output := filepath.Join(root, "data")
	if err := ensureEmptyOutput(output); err != nil {
		return RestoreResult{}, err
	}
	if err := rebuildChain(ctx, spec, store, toolRoot, workDir, major, output); err != nil {
		return RestoreResult{}, err
	}
	archive := filepath.Join(root, walArchiveFolder)
	defer os.RemoveAll(archive)
	binDir := filepath.Join(toolRoot, "postgresql", fmt.Sprintf("postgresql-%d", major), "bin")
	var target *time.Time
	var stop *stopPoint
	if spec.PhysicalRestore.IncludeWAL {
		if stop, err = stoppedAt(ctx, spec, store, binDir, workDir); err != nil {
			return RestoreResult{}, err
		}
		if target, err = restoreWAL(ctx, spec, store, output, archive); err != nil {
			return RestoreResult{}, err
		}
	}
	recovery := newRecovery(binDir, output, workDir, spec)
	recovered, err := recovery.run(ctx, target, inspect)
	if err != nil {
		return RestoreResult{}, err
	}
	if stop != nil {
		if err := reachedStop(recovered, stop); err != nil {
			return RestoreResult{}, err
		}
		recovered.StoppedLSN = stop.text
	}
	logRecovered(spec, recovered, target)
	if recovered.RecoveredTimeline == "" {
		recovered.RecoveredTimeline = spec.PhysicalRestore.Artifacts[len(spec.PhysicalRestore.Artifacts)-1].TimelineID
	}
	if recovered.RestoredSize, err = directorySize(output); err != nil {
		return RestoreResult{}, err
	}
	return recovered, nil
}

// logRecovered says in the restore's log which point a restore that replayed WAL reached.
func logRecovered(spec run.Spec, recovered RestoreResult, target *time.Time) {
	if !spec.PhysicalRestore.IncludeWAL {
		return
	}
	point := "the newest WAL in the archive"
	switch {
	case recovered.StoppedLSN != "":
		point = "where the database stopped"
	case target != nil:
		point = target.UTC().Format(time.RFC3339Nano)
	}
	last := "no transaction replayed"
	if !recovered.RecoveredAt.IsZero() {
		last = "its last transaction at " + recovered.RecoveredAt.UTC().Format(time.RFC3339Nano)
	}
	fmt.Fprintf(os.Stderr, "restored to %s: WAL %s, %s\n", point, recovered.RecoveredLSN, last)
}

// walArchiveFolder is where a restore puts the WAL it replays: beside the database's files, on its Volume, and gone
// once the database is recovered.
const walArchiveFolder = ".fastploy-wal"

// rebuildChain extracts the chain's base backups, verifies each against its manifest, and combines an incremental
// chain into output.
func rebuildChain(ctx context.Context, spec run.Spec, store *blob.Store, toolRoot, workDir string, major int, output string) error {
	chain := spec.PhysicalRestore.Artifacts
	if len(chain) == 1 {
		if err := extractArtifact(ctx, store, spec.RecoveryKey, chain[0], output); err != nil {
			return err
		}
		return verifyBackup(ctx, toolRoot, major, output)
	}
	inputs := make([]string, 0, len(chain))
	for index, artifact := range chain {
		directory := filepath.Join(workDir, fmt.Sprintf("chain-%03d", index))
		if err := os.Mkdir(directory, 0o700); err != nil {
			return fmt.Errorf("create physical chain directory: %w", err)
		}
		if err := extractArtifact(ctx, store, spec.RecoveryKey, artifact, directory); err != nil {
			return err
		}
		if err := verifyBackup(ctx, toolRoot, major, directory); err != nil {
			return err
		}
		inputs = append(inputs, directory)
	}
	if err := combineBackups(ctx, toolRoot, major, inputs, output); err != nil {
		return err
	}
	for _, directory := range inputs {
		_ = os.RemoveAll(directory)
	}
	return nil
}

// restoreWAL downloads the WAL the restore replays into archive and arms PostgreSQL's archive recovery from it. It
// answers the recovery target, or nil to replay to the end of the WAL: a target at or after the last WAL uploaded
// is the end of it.
func restoreWAL(ctx context.Context, spec run.Spec, store *blob.Store, output, archive string) (*time.Time, error) {
	metadata, err := readWALRecords(ctx, spec, store)
	if err != nil {
		return nil, err
	}
	tip := spec.PhysicalRestore.Artifacts[len(spec.PhysicalRestore.Artifacts)-1]
	selected, histories, err := selectWALRestoreSet(metadata, tip, spec.PhysicalRestore.RecoveryTargetTime)
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(archive, 0o700); err != nil {
		return nil, fmt.Errorf("create WAL restore archive: %w", err)
	}
	// The segment in progress first: its stream replaces it every few seconds, so it is read while the listing
	// still names it.
	ordered := make([]walMetadata, 0, len(selected)+len(histories))
	if last := selected[len(selected)-1]; last.Partial {
		ordered = append(ordered, last)
		selected = selected[:len(selected)-1]
	}
	ordered = append(append(ordered, histories...), selected...)
	reachable := time.Time{}
	for _, entry := range ordered {
		name := strings.TrimSuffix(entry.FileName, ".partial")
		if err := restoreWALObjectRetrying(ctx, store, spec.RecoveryKey, entry, filepath.Join(archive, name)); err != nil {
			return nil, err
		}
		if !strings.HasSuffix(name, ".history") && entry.ReceivedAt.After(reachable) {
			reachable = entry.ReceivedAt
		}
	}
	var target *time.Time
	if spec.PhysicalRestore.RecoveryTargetTime != "" {
		value, parseErr := time.Parse(time.RFC3339, spec.PhysicalRestore.RecoveryTargetTime)
		if parseErr != nil {
			return nil, errors.New("invalid PostgreSQL recovery target")
		}
		if value.Before(reachable) {
			target = &value
		}
	}
	if err := armRecovery(output, archive, target); err != nil {
		return nil, err
	}
	return target, nil
}

// readWALRecords reads and authenticates every WAL record of the restore's generation.
func readWALRecords(ctx context.Context, spec run.Spec, store *blob.Store) ([]walMetadata, error) {
	prefix := spec.PhysicalRestore.WALObjectPrefix + "/"
	generation, _ := strconv.Atoi(filepath.Base(spec.PhysicalRestore.WALObjectPrefix))
	storedKeys, err := store.List(ctx, prefix)
	if err != nil {
		return nil, err
	}
	metadata := make([]walMetadata, 0)
	for _, key := range storedKeys {
		if !strings.HasSuffix(key, walMetadataSuffix) {
			continue
		}
		body, readErr := store.ReadSmall(ctx, key)
		if readErr != nil {
			return nil, fmt.Errorf("read WAL metadata: %w", readErr)
		}
		entry, verifyErr := verifyWALMetadata(body, spec.RecoveryKey)
		if verifyErr != nil {
			return nil, verifyErr
		}
		validName := finalizedWALPattern.MatchString(entry.FileName) ||
			(entry.Partial && partialWALPattern.MatchString(entry.FileName))
		if entry.OrganizationID != spec.OrganizationID || entry.PolicyID != spec.PolicyID ||
			entry.Generation != generation || entry.ObjectKey+walMetadataSuffix != key ||
			entry.ObjectKey != prefix+entry.FileName || !validName {
			return nil, errors.New("WAL metadata is outside the protected PostgreSQL policy")
		}
		metadata = append(metadata, entry)
	}
	return metadata, nil
}

// restoreWALObjectRetrying reads a WAL file, again when its stream replaced it while it was read: only the segment
// in progress is ever replaced.
func restoreWALObjectRetrying(ctx context.Context, store *blob.Store, recoveryKey string, entry walMetadata, output string) error {
	attempts := 1
	if entry.Partial {
		attempts = 3
	}
	var err error
	for attempt := 0; attempt < attempts; attempt++ {
		_ = os.Remove(output)
		if err = restoreWALObject(ctx, store, recoveryKey, entry.ObjectKey, output); err == nil {
			return nil
		}
	}
	return err
}

// recoverySettings are the settings a restore sets in postgresql.auto.conf, and takes out again once the database
// is recovered; an earlier restore's are taken out before.
var recoverySettings = []string{"restore_command", "recovery_target", "recovery_end_command", "recovery_target_action",
	"recovery_target_timeline", "recovery_target_time", "recovery_target_lsn", "recovery_target_xid",
	"recovery_target_name", "recovery_target_inclusive"}

// armRecovery makes PostgreSQL replay the archive's WAL to target, or to its end, and promote.
func armRecovery(output, archive string, target *time.Time) error {
	configuration := "restore_command = 'cp " + archive + "/%f %p'\n" +
		"recovery_target_action = 'promote'\nrecovery_target_timeline = 'latest'\n"
	if target != nil {
		configuration += "recovery_target_time = '" + target.UTC().Format("2006-01-02 15:04:05.999999-07") + "'\n"
	}
	if err := rewriteAutoConf(output, configuration); err != nil {
		return err
	}
	if err := os.WriteFile(filepath.Join(output, "recovery.signal"), nil, 0o600); err != nil {
		return fmt.Errorf("arm PostgreSQL point-in-time recovery: %w", err)
	}
	return nil
}

// rewriteAutoConf replaces the recovery settings of the data directory's postgresql.auto.conf with addition.
func rewriteAutoConf(output, addition string) error {
	path := filepath.Join(output, "postgresql.auto.conf")
	body, err := os.ReadFile(path)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("read PostgreSQL recovery configuration: %w", err)
	}
	kept := make([]string, 0)
	for _, line := range strings.Split(string(body), "\n") {
		if line == "" || isRecoverySetting(line) {
			continue
		}
		kept = append(kept, line)
	}
	content := strings.Join(kept, "\n")
	if content != "" {
		content += "\n"
	}
	if err := os.WriteFile(path, []byte(content+addition), 0o600); err != nil {
		return fmt.Errorf("write PostgreSQL recovery configuration: %w", err)
	}
	return nil
}

func isRecoverySetting(line string) bool {
	name := strings.TrimSpace(strings.SplitN(line, "=", 2)[0])
	for _, setting := range recoverySettings {
		if name == setting {
			return true
		}
	}
	return false
}

// selectWALRestoreSet is the WAL a restore from the chain's tip replays: every segment from the tip's end on, along
// the newest timeline that descends from the tip's, without a gap. A partial segment, uploaded before PostgreSQL
// finished it, stands in for its segment only at the very end, where no finished one has come yet.
func selectWALRestoreSet(entries []walMetadata, tip run.PhysicalRestoreArtifact, targetText string) ([]walMetadata, []walMetadata, error) {
	timelineValue, err := strconv.ParseUint(tip.TimelineID, 10, 32)
	if err != nil {
		return nil, nil, errors.New("invalid recovery timeline")
	}
	tipLSN, err := parseLSN(tip.WALEnd)
	if err != nil {
		return nil, nil, err
	}
	var target *time.Time
	if targetText != "" {
		value, parseErr := time.Parse(time.RFC3339, targetText)
		if parseErr != nil {
			return nil, nil, errors.New("invalid PostgreSQL recovery target")
		}
		target = &value
	}
	segmentsByTimeline, historyByTimeline, err := groupWALRecords(entries)
	if err != nil {
		return nil, nil, err
	}
	timelinePath, histories, err := latestTimelinePath(uint32(timelineValue), historyByTimeline)
	if err != nil {
		return nil, nil, err
	}
	if own, ok := historyByTimeline[uint32(timelineValue)]; ok {
		histories = append([]walMetadata{own}, histories...)
	}
	cursor := tipLSN
	selected := make([]walMetadata, 0)
	var reachableTime time.Time
	for index, timeline := range timelinePath {
		segments := segmentsByTimeline[timeline]
		var switchPoint uint64
		if index+1 < len(timelinePath) {
			switchPoint, _ = parseLSN(historyByTimeline[timelinePath[index+1]].SwitchLSN)
		}
		timelineSelected := 0
		for _, segment := range segments {
			start, startErr := parseLSN(segment.StartLSN)
			end, endErr := parseLSN(segment.EndLSN)
			if startErr != nil || endErr != nil || start >= end {
				return nil, nil, errors.New("WAL metadata contains invalid coordinates")
			}
			if end <= cursor {
				continue
			}
			if start > cursor || (len(selected) > 0 && selected[len(selected)-1].Partial) {
				return nil, nil, errors.New("continuous WAL archive contains a gap")
			}
			selected = append(selected, segment)
			timelineSelected++
			cursor = end
			if segment.ReceivedAt.After(reachableTime) {
				reachableTime = segment.ReceivedAt
			}
			if switchPoint != 0 && cursor >= switchPoint {
				break
			}
		}
		if switchPoint != 0 {
			if cursor < switchPoint || (len(selected) > 0 && selected[len(selected)-1].Partial) {
				return nil, nil, errors.New("continuous WAL archive does not reach the next PostgreSQL timeline")
			}
			cursor = switchPoint
		} else if timelineSelected == 0 {
			return nil, nil, errors.New("continuous WAL archive does not cover the latest PostgreSQL timeline")
		}
	}
	if len(selected) == 0 {
		return nil, nil, errors.New("continuous WAL archive does not cover the selected recovery point")
	}
	if target != nil && target.After(reachableTime) {
		return nil, nil, fmt.Errorf("continuous WAL archive reaches %s, before the requested recovery time", reachableTime.UTC().Format(time.RFC3339))
	}
	return selected, histories, nil
}

// groupWALRecords sorts the records by timeline: each timeline's segments in order, a finished segment in place of a
// partial upload of it, and each timeline's history.
func groupWALRecords(entries []walMetadata) (map[uint32][]walMetadata, map[uint32]walMetadata, error) {
	segments := make(map[uint32]map[string]walMetadata)
	historyByTimeline := make(map[uint32]walMetadata)
	for _, entry := range entries {
		if strings.HasSuffix(entry.FileName, ".history") {
			if entry.ParentTimeline == 0 || entry.ParentTimeline >= entry.TimelineID {
				return nil, nil, errors.New("WAL archive contains invalid timeline history")
			}
			if _, coordinateErr := parseLSN(entry.SwitchLSN); coordinateErr != nil {
				return nil, nil, errors.New("WAL archive contains invalid timeline switch coordinates")
			}
			if _, duplicate := historyByTimeline[entry.TimelineID]; duplicate {
				return nil, nil, errors.New("WAL archive contains duplicate timeline history")
			}
			historyByTimeline[entry.TimelineID] = entry
			continue
		}
		if segments[entry.TimelineID] == nil {
			segments[entry.TimelineID] = map[string]walMetadata{}
		}
		name := strings.TrimSuffix(entry.FileName, ".partial")
		if kept, ok := segments[entry.TimelineID][name]; ok && !kept.Partial {
			continue
		}
		segments[entry.TimelineID][name] = entry
	}
	segmentsByTimeline := make(map[uint32][]walMetadata, len(segments))
	for timeline, byName := range segments {
		ordered := make([]walMetadata, 0, len(byName))
		for _, segment := range byName {
			ordered = append(ordered, segment)
		}
		sort.Slice(ordered, func(left, right int) bool {
			leftLSN, _ := parseLSN(ordered[left].StartLSN)
			rightLSN, _ := parseLSN(ordered[right].StartLSN)
			return leftLSN < rightLSN
		})
		segmentsByTimeline[timeline] = ordered
	}
	return segmentsByTimeline, historyByTimeline, nil
}

func latestTimelinePath(base uint32, histories map[uint32]walMetadata) ([]uint32, []walMetadata, error) {
	latest := base
	for timeline := range histories {
		seen := map[uint32]bool{}
		cursor := timeline
		for cursor != base {
			if seen[cursor] {
				return nil, nil, errors.New("WAL timeline history contains a cycle")
			}
			seen[cursor] = true
			history, ok := histories[cursor]
			if !ok {
				cursor = 0
				break
			}
			cursor = history.ParentTimeline
		}
		if cursor == base && timeline > latest {
			latest = timeline
		}
	}
	path := []uint32{latest}
	selectedHistories := make([]walMetadata, 0)
	for latest != base {
		history, ok := histories[latest]
		if !ok {
			return nil, nil, errors.New("WAL timeline history is incomplete")
		}
		selectedHistories = append(selectedHistories, history)
		latest = history.ParentTimeline
		path = append(path, latest)
	}
	for left, right := 0, len(path)-1; left < right; left, right = left+1, right-1 {
		path[left], path[right] = path[right], path[left]
	}
	for left, right := 0, len(selectedHistories)-1; left < right; left, right = left+1, right-1 {
		selectedHistories[left], selectedHistories[right] = selectedHistories[right], selectedHistories[left]
	}
	return path, selectedHistories, nil
}

func restoreWALObject(ctx context.Context, store *blob.Store, recoveryKey, key, output string) error {
	encrypted, err := store.Open(ctx, key)
	if err != nil {
		return fmt.Errorf("open WAL object %s: %w", filepath.Base(key), err)
	}
	defer encrypted.Close()
	id := uuid.NewSHA1(uuid.NameSpaceURL, []byte(key))
	decrypted, err := cryptostream.NewReader(encrypted, recoveryKey, id)
	if err != nil {
		return fmt.Errorf("decrypt WAL object %s: %w", filepath.Base(key), err)
	}
	decoder, err := zstd.NewReader(decrypted)
	if err != nil {
		return fmt.Errorf("decompress WAL object %s: %w", filepath.Base(key), err)
	}
	defer decoder.Close()
	file, err := os.OpenFile(output, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	_, copyErr := io.Copy(file, decoder)
	_, authErr := io.Copy(io.Discard, decrypted)
	closeErr := file.Close()
	return errors.Join(copyErr, authErr, closeErr)
}

func parseLSN(value string) (uint64, error) {
	parts := strings.Split(value, "/")
	if len(parts) != 2 {
		return 0, errors.New("invalid PostgreSQL LSN")
	}
	high, highErr := strconv.ParseUint(parts[0], 16, 32)
	low, lowErr := strconv.ParseUint(parts[1], 16, 32)
	if highErr != nil || lowErr != nil {
		return 0, errors.New("invalid PostgreSQL LSN")
	}
	return high<<32 | low, nil
}

func extractArtifact(ctx context.Context, store *blob.Store, recoveryKey string, artifact run.PhysicalRestoreArtifact, destination string) error {
	id := uuid.MustParse(artifact.ArtifactID)
	encrypted, err := store.Open(ctx, artifact.ObjectKey)
	if err != nil {
		return fmt.Errorf("open physical backup artifact: %w", err)
	}
	defer encrypted.Close()
	decrypted, err := cryptostream.NewReader(encrypted, recoveryKey, id)
	if err != nil {
		return fmt.Errorf("decrypt physical backup artifact: %w", err)
	}
	var archiveReader io.Reader = decrypted
	var decoder *zstd.Decoder
	if artifact.Codec == "ZSTD" {
		decoder, err = zstd.NewReader(decrypted)
		if err != nil {
			return fmt.Errorf("decompress physical backup artifact: %w", err)
		}
		defer decoder.Close()
		archiveReader = decoder
	}
	if err := extractTar(archiveReader, destination); err != nil {
		return err
	}
	if _, err := io.Copy(io.Discard, archiveReader); err != nil {
		return err
	}
	if _, err := io.Copy(io.Discard, decrypted); err != nil {
		return err
	}
	manifest, err := store.Open(ctx, artifact.ManifestObjectKey)
	if err != nil {
		return fmt.Errorf("open physical backup manifest: %w", err)
	}
	defer manifest.Close()
	manifestReader, err := cryptostream.NewReader(manifest, recoveryKey, id)
	if err != nil {
		return fmt.Errorf("decrypt physical backup manifest: %w", err)
	}
	file, err := os.OpenFile(filepath.Join(destination, "backup_manifest"), os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return fmt.Errorf("create physical backup manifest: %w", err)
	}
	written, copyErr := io.Copy(file, io.LimitReader(manifestReader, maxManifestBytes+1))
	closeErr := file.Close()
	if written > maxManifestBytes {
		return errors.New("physical backup manifest exceeds 64 MiB")
	}
	if copyErr != nil || closeErr != nil {
		return errors.Join(copyErr, closeErr)
	}
	return nil
}

func extractTar(reader io.Reader, destination string) error {
	archive := tar.NewReader(reader)
	root, err := filepath.Abs(destination)
	if err != nil {
		return err
	}
	for {
		header, err := archive.Next()
		if errors.Is(err, io.EOF) {
			return nil
		}
		if err != nil {
			return fmt.Errorf("read physical backup archive: %w", err)
		}
		cleanName := filepath.Clean(header.Name)
		if cleanName == "." || filepath.IsAbs(cleanName) || cleanName == ".." || strings.HasPrefix(cleanName, ".."+string(filepath.Separator)) {
			return fmt.Errorf("physical backup contains unsafe path %q", header.Name)
		}
		target := filepath.Join(root, cleanName)
		if target != root && !strings.HasPrefix(target, root+string(filepath.Separator)) {
			return fmt.Errorf("physical backup path escapes restore root: %q", header.Name)
		}
		switch header.Typeflag {
		case tar.TypeDir:
			if err := os.MkdirAll(target, header.FileInfo().Mode().Perm()); err != nil {
				return err
			}
		case tar.TypeReg, tar.TypeRegA:
			if err := os.MkdirAll(filepath.Dir(target), 0o700); err != nil {
				return err
			}
			file, err := os.OpenFile(target, os.O_CREATE|os.O_EXCL|os.O_WRONLY, header.FileInfo().Mode().Perm())
			if err != nil {
				return err
			}
			written, copyErr := io.CopyN(file, archive, header.Size)
			closeErr := file.Close()
			if copyErr != nil || closeErr != nil || written != header.Size {
				return errors.Join(copyErr, closeErr, fmt.Errorf("extract %q: wrote %d of %d bytes", header.Name, written, header.Size))
			}
		default:
			return fmt.Errorf("physical backup contains unsupported entry type for %q", header.Name)
		}
	}
}

func verifyBackup(ctx context.Context, toolRoot string, major int, directory string) error {
	binary := filepath.Join(toolRoot, "postgresql", fmt.Sprintf("postgresql-%d", major), "bin", "pg_verifybackup")
	command := exec.CommandContext(ctx, binary, "-m", filepath.Join(directory, "backup_manifest"), directory)
	if output, err := command.CombinedOutput(); err != nil {
		return fmt.Errorf("pg_verifybackup rejected physical artifact: %w: %s", err, strings.TrimSpace(string(output)))
	}
	return nil
}

func combineBackups(ctx context.Context, toolRoot string, major int, inputs []string, output string) error {
	binary := filepath.Join(toolRoot, "postgresql", fmt.Sprintf("postgresql-%d", major), "bin", "pg_combinebackup")
	args := append([]string{"-o", output}, inputs...)
	command := exec.CommandContext(ctx, binary, args...)
	if result, err := command.CombinedOutput(); err != nil {
		failure := fmt.Errorf("pg_combinebackup failed: %w: %s", err, strings.TrimSpace(string(result)))
		return diskfull.Explain(failure, string(result))
	}
	return nil
}

func ensureEmptyOutput(output string) error {
	if entries, err := os.ReadDir(output); err == nil && len(entries) > 0 {
		return errors.New("physical restore output is not empty")
	} else if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(output), 0o770); err != nil {
		return err
	}
	return nil
}

func directorySize(root string) (int64, error) {
	var total int64
	err := filepath.Walk(root, func(_ string, info os.FileInfo, err error) error {
		if err != nil {
			return err
		}
		if info.Mode().IsRegular() {
			total += info.Size()
		}
		return nil
	})
	return total, err
}
