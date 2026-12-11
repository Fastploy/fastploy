// SPDX-License-Identifier: Apache-2.0
// Continuous WAL supervision adapted from Databasus, run by the Fastploy Agent as a database's WAL stream:
// a service with a persistent spool on the database's Server and a storage credential the Agent keeps fresh.

package physicalpostgres

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/google/uuid"
	"github.com/klauspost/compress/zstd"

	"github.com/fastploy/fastploy/backup-runner/internal/blob"
	"github.com/fastploy/fastploy/backup-runner/internal/cryptostream"
	"github.com/fastploy/fastploy/backup-runner/internal/run"
)

const (
	// walQueueRoot is the WAL stream's spool, which the Agent keeps on the Server across restarts: one folder per
	// generation, each pg_receivewal's directory.
	walQueueRoot          = "/wal/queue"
	walUploadPollInterval = time.Second
	// walPartialInterval is how often the segment being written is uploaded as it stands, which bounds the recovery
	// point while the database writes less than a segment.
	walPartialInterval = 5 * time.Second
	walQueueHighBytes  = int64(1024 * 1024 * 1024)
	walQueueLowBytes   = int64(256 * 1024 * 1024)
	walMetadataVersion = 2
	// walDrainingFile is the file the Agent keeps beside the credential while the stream drains.
	walDrainingFile = "draining"
	walDrainPoll    = time.Second
)

var (
	finalizedWALPattern = regexp.MustCompile(`^(?:[0-9A-F]{24}|[0-9A-F]{8}\.history)$`)
	partialWALPattern   = regexp.MustCompile(`^[0-9A-F]{24}\.partial$`)
	generationPattern   = regexp.MustCompile(`^[1-9][0-9]{0,8}$`)
)

const walMetadataSuffix = ".wal.json"

// walStreamedMarker is the file a generation's spool folder holds once its stream took the slot: from then on, WAL
// the database removes before the stream received it is a gap in the generation's archive.
const walStreamedMarker = ".streamed"

// ErrWALGap is WAL the database removed before the stream received it, its slot lost when the WAL it kept passed
// max_slot_wal_keep_size: the generation's archive cannot be replayed past it, so the stream stops and the control
// plane starts the next generation, whose first base backup is restorable again.
var ErrWALGap = errors.New("the database removed WAL this stream had not received")

// walMetadata is a WAL file's signed record. Partial is a segment as it stood when it was uploaded, before
// PostgreSQL finished it: each upload of it is an object of its own, and its full segment replaces it.
type walMetadata struct {
	Version        int       `json:"version"`
	OrganizationID string    `json:"organizationId"`
	PolicyID       string    `json:"policyId"`
	Generation     int       `json:"generation"`
	ObjectKey      string    `json:"objectKey"`
	FileName       string    `json:"fileName"`
	Partial        bool      `json:"partial,omitempty"`
	TimelineID     uint32    `json:"timelineId"`
	ParentTimeline uint32    `json:"parentTimelineId,omitempty"`
	SwitchLSN      string    `json:"switchLsn,omitempty"`
	StartLSN       string    `json:"startLsn,omitempty"`
	EndLSN         string    `json:"endLsn,omitempty"`
	StoredBytes    int64     `json:"storedBytes"`
	SHA256         string    `json:"sha256"`
	ReceivedAt     time.Time `json:"receivedAt"`
	// DataUntil is when the last commit the archive holds with this file was made, left out while it is not known.
	DataUntil time.Time `json:"dataUntil,omitzero"`
	// ReachedLSN is how far the WAL in a partial segment goes, left out when that is not known.
	ReachedLSN string `json:"reachedLsn,omitempty"`
	HMACSHA256 string `json:"hmacSha256"`
}

// StreamWAL streams the database's WAL into its spool with pg_receivewal and uploads it from there, until ctx ends.
// It holds the spool's lock, so a second stream of the same policy waits rather than writes beside it, and starts
// once the database accepts writes: a database still replaying a restore has no slot to stream from. A draining stream
// only uploads (untilDraining).
func StreamWAL(ctx context.Context, spec run.Spec, newBackend BackendFactory, toolRoot, tempRoot string) error {
	if spec.Action != run.ActionWALStream || spec.WAL == nil {
		return errors.New("PostgreSQL WAL stream configuration is required")
	}
	major, err := postgresMajor(spec.Database.Version)
	if err != nil || (major < 17 || major > 19) {
		return fmt.Errorf("unsupported WAL source PostgreSQL version: %s", spec.Database.Version)
	}
	binDir := filepath.Join(toolRoot, "postgresql", fmt.Sprintf("postgresql-%d", major), "bin")
	queue := filepath.Join(walQueueRoot, strconv.Itoa(spec.WAL.Generation))
	if err := os.MkdirAll(filepath.Join(queue, "archive_status"), 0o700); err != nil {
		return fmt.Errorf("create persistent WAL queue: %w", err)
	}
	unlock, err := lockWALQueue(ctx, walQueueRoot)
	if err != nil {
		return nil
	}
	defer unlock()
	credentialDir, err := os.MkdirTemp(tempRoot, "fastploy-wal-")
	if err != nil {
		return fmt.Errorf("create WAL credential workspace: %w", err)
	}
	defer os.RemoveAll(credentialDir)
	pgpassPath, err := writePgpass(credentialDir, spec.Database)
	if err != nil {
		return err
	}

	marker := filepath.Join(filepath.Dir(spec.WAL.CredentialFile), walDrainingFile)
	uploadCtx, cancelUploads := context.WithCancel(ctx)
	var uploads sync.WaitGroup
	uploads.Add(1)
	go func() {
		defer uploads.Done()
		uploader := newWALUploader(spec, newWALStorage(spec, newBackend, time.Now), walQueueRoot, time.Now)
		uploader.content = contentOf(filepath.Join(binDir, "pg_waldump"), credentialDir)
		uploader.confirmer.position = walEndOf(filepath.Join(binDir, "psql"), pgpassPath, spec.Database, marker)
		uploader.run(uploadCtx)
	}()
	defer func() { cancelUploads(); uploads.Wait() }()

	return untilDraining(ctx, marker, walDrainPoll, func(ctx context.Context) error {
		if err := waitForPrimary(ctx, filepath.Join(binDir, "psql"), pgpassPath, spec.Database); err != nil {
			return nil
		}
		if err := ensureWALSlot(ctx, filepath.Join(binDir, "psql"), pgpassPath, spec.Database, spec.WAL.SlotName, queue); err != nil {
			return err
		}
		return receiveWAL(ctx, spec, filepath.Join(binDir, "pg_receivewal"), pgpassPath, walQueueRoot, queue)
	})
}

// untilDraining runs stream until ctx ends or the Agent marks the stream draining (marker, beside the credential;
// agent/internal/proto/v1 WALDrainingPath), and then only lets the uploads go on until ctx ends: a stream the
// database moved away from never takes the replication slot from the database's new stream.
func untilDraining(ctx context.Context, marker string, poll time.Duration, stream func(context.Context) error) error {
	draining := func() bool { _, err := os.Stat(marker); return err == nil }
	if !draining() {
		streamCtx, stop := context.WithCancel(ctx)
		watched := make(chan struct{})
		go func() {
			defer close(watched)
			for {
				select {
				case <-streamCtx.Done():
					return
				case <-time.After(poll):
					if draining() {
						stop()
						return
					}
				}
			}
		}()
		err := stream(streamCtx)
		stop()
		<-watched
		if ctx.Err() != nil || !draining() {
			return err
		}
	}
	fmt.Fprintln(os.Stderr, "this WAL stream drains: it uploads its spool and leaves the replication slot to the database's new stream")
	<-ctx.Done()
	return nil
}

// receiveWAL runs pg_receivewal until ctx ends, pausing it while the spool (root) is over its high mark and restarting
// it after a failure, until it fails five times in a row within 15 seconds of starting, or at once when the database
// removed WAL it had not received (ErrWALGap), which no restart brings back.
func receiveWAL(ctx context.Context, spec run.Spec, binary, pgpassPath, root, queue string) error {
	backoff := 2 * time.Second
	rapidFailures := 0
	for ctx.Err() == nil {
		if err := waitForWALQueue(ctx, root, walQueueLowBytes); err != nil {
			return nil
		}
		runCtx, cancel := context.WithCancel(ctx)
		command, stderr := receiveWALCommand(runCtx, binary, pgpassPath, spec, queue)
		started := time.Now()
		if err := command.Start(); err != nil {
			cancel()
			return fmt.Errorf("start pg_receivewal: %w", err)
		}
		backpressure := make(chan bool, 1)
		go monitorWALQueue(runCtx, root, cancel, backpressure)
		waitErr := command.Wait()
		cancel()
		paused := <-backpressure
		if ctx.Err() != nil {
			return nil
		}
		if paused {
			backoff, rapidFailures = 2*time.Second, 0
			continue
		}
		message := strings.TrimSpace(stderr.String())
		if walRemoved(message) {
			return fmt.Errorf("%w: %s", ErrWALGap, message)
		}
		if time.Since(started) >= 15*time.Second {
			backoff, rapidFailures = 2*time.Second, 0
		} else {
			rapidFailures++
		}
		if rapidFailures >= 5 {
			return fmt.Errorf("pg_receivewal failed repeatedly: %w: %s", waitErr, message)
		}
		fmt.Fprintf(os.Stderr, "pg_receivewal stopped (%v): %s; it starts again in %s\n", waitErr, message, backoff)
		select {
		case <-ctx.Done():
			return nil
		case <-time.After(backoff):
		}
		backoff = min(backoff*2, 30*time.Minute)
	}
	return nil
}

// lockWALQueue takes the spool's lock, waiting while another stream holds it.
func lockWALQueue(ctx context.Context, root string) (func(), error) {
	file, err := os.OpenFile(filepath.Join(root, ".lock"), os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, fmt.Errorf("open WAL queue lock: %w", err)
	}
	announced := false
	for {
		err := syscall.Flock(int(file.Fd()), syscall.LOCK_EX|syscall.LOCK_NB)
		if err == nil {
			return func() { _ = syscall.Flock(int(file.Fd()), syscall.LOCK_UN); _ = file.Close() }, nil
		}
		if !errors.Is(err, syscall.EWOULDBLOCK) {
			_ = file.Close()
			return nil, fmt.Errorf("lock WAL queue: %w", err)
		}
		if !announced {
			fmt.Fprintln(os.Stderr, "another WAL stream holds this spool; waiting for it to stop")
			announced = true
		}
		select {
		case <-ctx.Done():
			_ = file.Close()
			return nil, ctx.Err()
		case <-time.After(time.Second):
		}
	}
}

// waitForPrimary waits until the database accepts writes: one still replaying a restore cannot keep a slot.
func waitForPrimary(ctx context.Context, psqlBinary, pgpassPath string, database run.Database) error {
	announced := false
	for {
		output, err := queryPSQL(ctx, psqlBinary, pgpassPath, database, "SELECT pg_is_in_recovery()")
		if err == nil && output == "f" {
			return nil
		}
		if !announced {
			fmt.Fprintln(os.Stderr, "waiting for the database to accept writes before streaming its WAL")
			announced = true
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(2 * time.Second):
		}
	}
}

// walRemoved is whether pg_receivewal failed because the database no longer has the WAL it asked for: the slot was
// invalidated, or the segment it resumes at was removed.
func walRemoved(message string) bool {
	return strings.Contains(message, "has already been removed") || strings.Contains(message, `"wal_removed"`)
}

// ensureWALSlot makes the policy's replication slot, again when the database lost it. With the stream's spool folder
// (queue), a slot lost after the generation's stream took it is a gap (ErrWALGap) and is left for the next generation's
// stream to make again; a base backup passes no folder.
func ensureWALSlot(ctx context.Context, psqlBinary, pgpassPath string, database run.Database, slot, queue string) error {
	if queue != "" {
		status, err := queryPSQL(ctx, psqlBinary, pgpassPath, database,
			"SELECT wal_status FROM pg_replication_slots WHERE slot_name = '"+slot+"'")
		if err != nil {
			return fmt.Errorf("verify WAL replication slot: %w", err)
		}
		if _, err := os.Stat(filepath.Join(queue, walStreamedMarker)); err == nil && status == "lost" {
			return fmt.Errorf("%w: its replication slot was invalidated", ErrWALGap)
		}
	}
	query := "DO $$ BEGIN " +
		"IF EXISTS (SELECT 1 FROM pg_replication_slots WHERE slot_name = '" + slot + "' AND wal_status = 'lost') THEN " +
		"PERFORM pg_drop_replication_slot('" + slot + "'); END IF; " +
		"IF NOT EXISTS (SELECT 1 FROM pg_replication_slots WHERE slot_name = '" + slot + "') THEN " +
		"PERFORM pg_create_physical_replication_slot('" + slot + "', true); END IF; END $$;"
	if err := runPSQL(ctx, psqlBinary, pgpassPath, database, query); err != nil {
		return fmt.Errorf("verify WAL replication slot: %w", err)
	}
	if queue != "" {
		if err := os.WriteFile(filepath.Join(queue, walStreamedMarker), nil, 0o600); err != nil {
			return fmt.Errorf("mark the WAL generation streamed: %w", err)
		}
	}
	return nil
}

func receiveWALCommand(ctx context.Context, binary, pgpassPath string, spec run.Spec, queue string) (*exec.Cmd, *boundedWALWriter) {
	command := exec.CommandContext(ctx, binary,
		"--directory="+queue,
		"--slot="+spec.WAL.SlotName,
		"--no-loop",
		"--synchronous",
		"--no-password",
		"-h", spec.Database.Host,
		"-p", strconv.Itoa(spec.Database.Port),
		"-U", spec.Database.Username,
	)
	command.Env = append(os.Environ(),
		"PGPASSFILE="+pgpassPath,
		"PGCONNECT_TIMEOUT=30",
		"PGSSLMODE="+normalizedSSLMode(spec.Database.SSLMode),
		"LC_ALL=C.UTF-8",
		"LANG=C.UTF-8",
	)
	command.Stdout = io.Discard
	stderr := &boundedWALWriter{remaining: 64 * 1024}
	command.Stderr = stderr
	return command, stderr
}

func putCompressedEncrypted(ctx context.Context, store *blob.Store, artifactID uuid.UUID, key, recoveryKey string, source io.Reader, compression ...zstd.EOption) (blob.PutResult, error) {
	reader, writer := io.Pipe()
	completed := make(chan error, 1)
	go func() {
		encrypted, err := cryptostream.NewWriter(writer, recoveryKey, artifactID)
		if err == nil {
			var compressor *zstd.Encoder
			compressor, err = zstd.NewWriter(encrypted, append([]zstd.EOption{zstd.WithEncoderLevel(zstd.SpeedDefault)}, compression...)...)
			if err == nil {
				_, err = io.Copy(compressor, source)
				err = errors.Join(err, compressor.Close())
			}
		}
		if encrypted != nil {
			err = errors.Join(err, encrypted.Close())
		}
		_ = writer.CloseWithError(err)
		completed <- err
	}()
	result, storageErr := store.Put(ctx, key, reader)
	_ = reader.CloseWithError(storageErr)
	return result, errors.Join(storageErr, <-completed)
}

// newWALMetadata is the record of a WAL file uploaded to objectKey: a timeline's history, a finished segment, or a
// partial one (fileName "<segment>.partial").
func newWALMetadata(spec run.Spec, generation int, fileName, objectKey string, result blob.PutResult, receivedAt time.Time, historyBody []byte) (walMetadata, error) {
	metadata := walMetadata{
		Version: walMetadataVersion, OrganizationID: spec.OrganizationID, PolicyID: spec.PolicyID,
		Generation: generation, ObjectKey: objectKey, FileName: fileName, StoredBytes: result.Size,
		SHA256: result.SHA256, ReceivedAt: receivedAt,
	}
	if strings.HasSuffix(fileName, ".history") {
		timeline, err := strconv.ParseUint(strings.TrimSuffix(fileName, ".history"), 16, 32)
		if err != nil {
			return walMetadata{}, errors.New("invalid PostgreSQL timeline history filename")
		}
		metadata.TimelineID = uint32(timeline)
		parent, switchLSN, err := parseTimelineHistory(historyBody)
		if err != nil || parent >= metadata.TimelineID {
			return walMetadata{}, errors.New("invalid PostgreSQL timeline history")
		}
		metadata.ParentTimeline = parent
		metadata.SwitchLSN = switchLSN
		return metadata, nil
	}
	segmentName, partial := strings.CutSuffix(fileName, ".partial")
	timeline, segment, err := parseWALFileName(segmentName)
	if err != nil {
		return walMetadata{}, err
	}
	metadata.Partial = partial
	metadata.TimelineID = timeline
	metadata.StartLSN = formatLSN(segment * 16 * 1024 * 1024)
	metadata.EndLSN = formatLSN((segment + 1) * 16 * 1024 * 1024)
	return metadata, nil
}

func parseTimelineHistory(body []byte) (uint32, string, error) {
	var parent uint64
	var switchLSN string
	found := false
	for _, rawLine := range strings.Split(string(body), "\n") {
		line := strings.TrimSpace(rawLine)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		fields := strings.Fields(line)
		if len(fields) < 2 {
			return 0, "", errors.New("invalid timeline history line")
		}
		value, timelineErr := strconv.ParseUint(fields[0], 10, 32)
		if timelineErr != nil {
			return 0, "", errors.New("invalid parent timeline")
		}
		if _, lsnErr := parseLSN(fields[1]); lsnErr != nil {
			return 0, "", lsnErr
		}
		parent, switchLSN, found = value, strings.ToUpper(fields[1]), true
	}
	if !found || parent == 0 {
		return 0, "", errors.New("timeline history is empty")
	}
	return uint32(parent), switchLSN, nil
}

func signWALMetadata(metadata walMetadata, recoveryKey string) ([]byte, error) {
	metadata.HMACSHA256 = ""
	unsigned, err := json.Marshal(metadata)
	if err != nil {
		return nil, err
	}
	mac := hmac.New(sha256.New, []byte(recoveryKey))
	_, _ = mac.Write(unsigned)
	metadata.HMACSHA256 = hex.EncodeToString(mac.Sum(nil))
	return json.Marshal(metadata)
}

func verifyWALMetadata(body []byte, recoveryKey string) (walMetadata, error) {
	var metadata walMetadata
	if err := json.Unmarshal(body, &metadata); err != nil {
		return walMetadata{}, errors.New("invalid WAL metadata")
	}
	if metadata.Version != walMetadataVersion || metadata.HMACSHA256 == "" {
		return walMetadata{}, errors.New("unsupported WAL metadata")
	}
	supplied, err := hex.DecodeString(metadata.HMACSHA256)
	if err != nil {
		return walMetadata{}, errors.New("invalid WAL metadata signature")
	}
	metadata.HMACSHA256 = ""
	unsigned, err := json.Marshal(metadata)
	if err != nil {
		return walMetadata{}, err
	}
	mac := hmac.New(sha256.New, []byte(recoveryKey))
	_, _ = mac.Write(unsigned)
	if !hmac.Equal(supplied, mac.Sum(nil)) {
		return walMetadata{}, errors.New("WAL metadata authentication failed")
	}
	metadata.HMACSHA256 = hex.EncodeToString(supplied)
	return metadata, nil
}

func parseWALFileName(name string) (uint32, uint64, error) {
	if len(name) != 24 {
		return 0, 0, errors.New("invalid PostgreSQL WAL filename")
	}
	timeline, timelineErr := strconv.ParseUint(name[:8], 16, 32)
	log, logErr := strconv.ParseUint(name[8:16], 16, 32)
	segment, segmentErr := strconv.ParseUint(name[16:24], 16, 32)
	if timelineErr != nil || logErr != nil || segmentErr != nil {
		return 0, 0, errors.New("invalid PostgreSQL WAL filename")
	}
	return uint32(timeline), log*256 + segment, nil
}

func formatLSN(value uint64) string {
	return fmt.Sprintf("%X/%08X", value>>32, value&0xffffffff)
}

func monitorWALQueue(ctx context.Context, root string, cancel context.CancelFunc, result chan<- bool) {
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			result <- false
			return
		case <-ticker.C:
			size, _ := directorySize(root)
			if size >= walQueueHighBytes {
				cancel()
				result <- true
				return
			}
		}
	}
}

func waitForWALQueue(ctx context.Context, root string, maximum int64) error {
	for {
		size, err := directorySize(root)
		if err == nil && size <= maximum {
			return nil
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(time.Second):
		}
	}
}

type boundedWALWriter struct {
	remaining int
	content   strings.Builder
}

func (writer *boundedWALWriter) Write(value []byte) (int, error) {
	written := len(value)
	if writer.remaining > 0 {
		toKeep := min(writer.remaining, len(value))
		_, _ = writer.content.Write(value[:toKeep])
		writer.remaining -= toKeep
	}
	return written, nil
}

func (writer *boundedWALWriter) String() string {
	return writer.content.String()
}
