// SPDX-License-Identifier: Apache-2.0

package physicalpostgres

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/google/uuid"
	"github.com/klauspost/compress/zstd"

	"github.com/fastploy/fastploy/backup-runner/internal/blob"
	"github.com/fastploy/fastploy/backup-runner/internal/run"
)

const (
	// walUploadsAtOnce is how many segments upload side by side. A segment takes three requests, one after the
	// other, so one segment at a time falls behind a database that writes more than a few tens of MB a second to a storage
	// far away (docs/backup-platform/architecture.md has the measurements).
	walUploadsAtOnce = 4
	// walUploadPartSize bounds the memory of the uploads, each of which holds a part: the stream has 512 MiB
	// (postgres-wal-stream.utils.ts). Most segments compress to less than one.
	walUploadPartSize = 8 * 1024 * 1024
)

// walCompression compresses a segment in a tenth of the memory a Backup's stream takes, as walUploadsAtOnce do at once.
var walCompression = []zstd.EOption{zstd.WithEncoderConcurrency(1), zstd.WithWindowSize(1024 * 1024), zstd.WithLowerEncoderMem(true)}

// walCredentialMargin is how long before its expiry a credential is no longer used, so no upload starts on one that
// stops working halfway.
const walCredentialMargin = 30 * time.Second

// WALCredential is the WAL stream's storage credential as the Agent writes it to the stream's credential file
// (agent/internal/runtime, walCredentialFile), and replaces it each time the control plane renews it.
// ExpiresAt is nil for a bucket's own key.
type WALCredential struct {
	Bucket          string     `json:"bucket"`
	Endpoint        string     `json:"endpoint"`
	Region          string     `json:"region"`
	PathStyle       bool       `json:"pathStyle"`
	Prefix          string     `json:"prefix"`
	AccessKeyID     string     `json:"accessKeyId"`
	SecretAccessKey string     `json:"secretAccessKey"`
	SessionToken    string     `json:"sessionToken"`
	ExpiresAt       *time.Time `json:"expiresAt"`
}

// BackendFactory is the storage a WAL credential signs for.
type BackendFactory func(WALCredential) (blob.Backend, error)

// walStorage is the store of the stream's current credential, read again from its file on every upload pass, so a
// renewed credential is used from the next pass on without a restart.
type walStorage struct {
	file       string
	prefix     string
	newBackend BackendFactory
	now        func() time.Time
	signature  [32]byte
	store      *blob.Store
}

func newWALStorage(spec run.Spec, newBackend BackendFactory, now func() time.Time) *walStorage {
	return &walStorage{file: spec.WAL.CredentialFile, prefix: spec.WAL.ObjectPrefix + "/", newBackend: newBackend, now: now}
}

// current is the store to upload with, or why there is none: the credential has not arrived, reaches another prefix,
// or expired and no new one has come.
func (w *walStorage) current() (*blob.Store, error) {
	body, err := os.ReadFile(w.file)
	if err != nil {
		return nil, errors.New("its storage credential has not arrived")
	}
	decoder := json.NewDecoder(bytes.NewReader(body))
	decoder.DisallowUnknownFields()
	var credential WALCredential
	if err := decoder.Decode(&credential); err != nil {
		return nil, errors.New("its storage credential file cannot be read")
	}
	if credential.Prefix != w.prefix {
		return nil, errors.New("its storage credential reaches another policy's WAL")
	}
	if credential.ExpiresAt != nil && !w.now().Add(walCredentialMargin).Before(*credential.ExpiresAt) {
		return nil, fmt.Errorf("its storage credential expired at %s and no new one has arrived",
			credential.ExpiresAt.UTC().Format(time.RFC3339))
	}
	signature := sha256.Sum256(body)
	if w.store != nil && signature == w.signature {
		return w.store, nil
	}
	backend, err := w.newBackend(credential)
	if err != nil {
		return nil, fmt.Errorf("its storage credential cannot be used: %w", err)
	}
	store, err := blob.NewStore(backend, blob.Options{PartSize: walUploadPartSize})
	if err != nil {
		return nil, err
	}
	w.store, w.signature = store, signature
	return store, nil
}

// partialUpload is the last upload of a generation's segment in progress: its file, when it was last changed, and how
// far its WAL went.
type partialUpload struct {
	name     string
	modified time.Time
	at       time.Time
	reached  uint64
}

// walUploader uploads the spool: each generation's finished segments and timeline histories, oldest first, and once
// none waits, the segment in progress every interval while it changes. The archive is usable only up to its first
// missing segment, so nothing is recorded in it before the WAL that precedes it. An older generation, which a
// restore of the database ended, is uploaded to its end, partial segment included, and then removed from the spool.
type walUploader struct {
	spec    run.Spec
	storage *walStorage
	root    string
	now     func() time.Time
	// interval bounds the recovery point while the database writes less than a segment.
	interval time.Duration
	// hurried is whether the segment in progress goes without waiting for the interval.
	hurried  atomic.Bool
	partials map[int]partialUpload
	// until is, by generation, when the last commit its archive holds was made.
	until map[int]time.Time
	// content reads a WAL file of the spool.
	content   func(ctx context.Context, queue, fileName string) walContent
	confirmer *walConfirmer
	paused    string
}

func newWALUploader(spec run.Spec, storage *walStorage, root string, now func() time.Time) *walUploader {
	return &walUploader{spec: spec, storage: storage, root: root, now: now,
		interval: time.Duration(spec.WAL.UploadIntervalSeconds) * time.Second, partials: map[int]partialUpload{},
		until:     map[int]time.Time{},
		content:   func(context.Context, string, string) walContent { return walContent{} },
		confirmer: newWALConfirmer(spec, now)}
}

// hurry uploads the segment in progress on the next pass, however recent its last upload: a database that stopped is
// often about to be restored, which waits until the archive holds all of its WAL.
func (u *walUploader) hurry() { u.hurried.Store(true) }

func (u *walUploader) run(ctx context.Context) {
	ticker := time.NewTicker(walUploadPollInterval)
	defer ticker.Stop()
	for {
		_ = u.pass(ctx)
		select {
		case <-ctx.Done():
			// The segment in progress as it stands when the stream stops, so a restart loses no recovery point.
			_ = u.pass(context.WithoutCancel(ctx))
			return
		case <-ticker.C:
		}
	}
}

// pass uploads what the spool holds now. While the credential is missing or expired it uploads nothing and the spool
// keeps every segment, up to its high mark, after which pg_receivewal pauses and the database keeps the rest for the
// stream's slot. The stream is healthy after a pass that uploaded everything, or that waits for its credential as it
// should; one whose uploads fail is not.
func (u *walUploader) pass(ctx context.Context) error {
	store, err := u.storage.current()
	if err != nil {
		if u.paused != err.Error() {
			fmt.Fprintf(os.Stderr, "WAL uploads paused: %s; the WAL stays on this Server until it can be uploaded\n", err)
			u.paused = err.Error()
		}
		u.healthy()
		return err
	}
	if u.paused != "" {
		fmt.Fprintln(os.Stderr, "WAL uploads resumed")
		u.paused = ""
	}
	u.confirmer.ask(ctx)
	hurried := u.hurried.Swap(false)
	var uploadErrors []error
	for _, generation := range u.generations() {
		if generation > u.spec.WAL.Generation {
			continue
		}
		queue := filepath.Join(u.root, strconv.Itoa(generation))
		if err := u.uploadFinished(ctx, store, generation, queue); err != nil {
			uploadErrors = append(uploadErrors, err)
			continue
		}
		ended := generation < u.spec.WAL.Generation
		if err := u.uploadPartial(ctx, store, generation, queue, ended, hurried); err != nil {
			uploadErrors = append(uploadErrors, err)
			continue
		}
		if !ended {
			if err := u.confirmer.confirm(ctx, store, u.partials[generation].name != ""); err != nil {
				uploadErrors = append(uploadErrors, err)
			}
			continue
		}
		_ = os.RemoveAll(queue)
		delete(u.partials, generation)
		delete(u.until, generation)
	}
	if len(uploadErrors) > 0 {
		if hurried {
			u.hurry()
		}
		return errors.Join(uploadErrors...)
	}
	u.healthy()
	return nil
}

// healthy writes the time of the pass to the spool's `.health`, which the stream's startup and readiness checks read.
func (u *walUploader) healthy() {
	_ = os.WriteFile(filepath.Join(u.root, ".health"), []byte(u.now().UTC().Format(time.RFC3339)), 0o600)
}

// generations are the spool's generation folders, oldest first.
func (u *walUploader) generations() []int {
	entries, _ := os.ReadDir(u.root)
	generations := make([]int, 0, len(entries))
	for _, entry := range entries {
		if !entry.IsDir() || !generationPattern.MatchString(entry.Name()) {
			continue
		}
		generation, _ := strconv.Atoi(entry.Name())
		generations = append(generations, generation)
	}
	sort.Ints(generations)
	return generations
}

func (u *walUploader) objectKey(generation int, fileName string) string {
	return fmt.Sprintf("%s/%d/%s", u.spec.WAL.ObjectPrefix, generation, fileName)
}

// finishedWAL is the finished segments and timeline histories the spool folder holds, oldest first.
func finishedWAL(queue string) ([]string, error) {
	entries, err := os.ReadDir(queue)
	if err != nil {
		return nil, err
	}
	names := make([]string, 0, len(entries))
	for _, entry := range entries {
		if !entry.IsDir() && finalizedWALPattern.MatchString(entry.Name()) {
			names = append(names, entry.Name())
		}
	}
	return names, nil
}

// uploadFinished uploads the finished segments and timeline histories the spool holds, walUploadsAtOnce side by side,
// and records each once everything before it is recorded, then removes it from the spool. It stops at the first that
// fails: what it uploaded after that one is not part of the archive, and stays in the spool for the next pass.
func (u *walUploader) uploadFinished(ctx context.Context, store *blob.Store, generation int, queue string) error {
	names, err := finishedWAL(queue)
	if err != nil {
		return err
	}
	uploadCtx, cancel := context.WithCancel(ctx)
	var uploads sync.WaitGroup
	defer func() { cancel(); uploads.Wait() }()
	type outcome struct {
		metadata walMetadata
		err      error
	}
	outcomes := make([]chan outcome, len(names))
	start := func(index int) {
		outcomes[index] = make(chan outcome, 1)
		uploads.Add(1)
		go func() {
			defer uploads.Done()
			metadata, err := u.store(uploadCtx, store, generation, queue, names[index])
			outcomes[index] <- outcome{metadata, err}
		}()
	}
	for index := range min(walUploadsAtOnce, len(names)) {
		start(index)
	}
	for index, name := range names {
		uploaded := <-outcomes[index]
		if uploaded.err != nil {
			return uploaded.err
		}
		u.until[generation] = later(u.until[generation], uploaded.metadata.DataUntil)
		uploaded.metadata.DataUntil = u.until[generation]
		if err := u.record(ctx, store, uploaded.metadata); err != nil {
			return err
		}
		_ = os.Remove(filepath.Join(queue, name))
		_ = os.Remove(filepath.Join(queue, "archive_status", name+".done"))
		// A pass over a full spool outlasts what the readiness check allows between two signs of health, and the time
		// between two confirmations.
		u.healthy()
		if generation == u.spec.WAL.Generation {
			u.confirmer.ask(ctx)
			if err := u.confirmer.confirm(ctx, store, true); err != nil {
				return err
			}
		}
		if next := index + walUploadsAtOnce; next < len(names) {
			start(next)
		}
	}
	return nil
}

// store uploads a finished segment or a timeline history and answers its record, not stored yet.
func (u *walUploader) store(ctx context.Context, store *blob.Store, generation int, queue, name string) (walMetadata, error) {
	metadata, err := u.upload(ctx, store, generation, queue, name)
	if err == nil && !strings.HasSuffix(name, ".history") {
		metadata.DataUntil = u.content(ctx, queue, name).lastCommit
	}
	return metadata, err
}

// uploadPartial uploads the segment pg_receivewal is writing, as it stands, when it changed since its last upload and
// that was an interval ago; hurried, and ended as the last of its generation, it goes at once. It leaves it while a
// finished segment waits, as that one goes first. One that looks unchanged is read again while the database is ahead of
// the archive, and when hurried, as WAL written right after an upload can leave the file's time as it was.
func (u *walUploader) uploadPartial(ctx context.Context, store *blob.Store, generation int, queue string, ended, hurried bool) error {
	name, err := partialWAL(queue)
	if err != nil || name == "" {
		return err
	}
	path := filepath.Join(queue, name)
	info, err := os.Stat(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	last := u.partials[generation]
	changed := last.name != name || info.ModTime().After(last.modified)
	if !changed && (ended || !hurried && !u.confirmer.behind()) {
		return nil
	}
	if !ended && !hurried && last.name == name && u.now().Sub(last.at) < u.interval {
		return nil
	}
	// Read before the segment is: a commit that arrives in between is uploaded without being counted.
	content := u.content(ctx, queue, name)
	if !changed && content.reached <= last.reached {
		u.partials[generation] = partialUpload{name: name, modified: last.modified, at: u.now(), reached: last.reached}
		return nil
	}
	if waiting, err := finishedWAL(queue); err != nil || len(waiting) > 0 {
		return err
	}
	metadata, err := u.upload(ctx, store, generation, queue, name)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	u.until[generation] = later(u.until[generation], content.lastCommit)
	metadata.DataUntil = u.until[generation]
	if content.reached > 0 {
		metadata.ReachedLSN = formatLSN(content.reached)
	}
	if err := u.record(ctx, store, metadata); err != nil {
		return err
	}
	u.partials[generation] = partialUpload{name: name, modified: info.ModTime(), at: u.now(), reached: content.reached}
	return nil
}

// partialWAL is the segment in progress in the spool folder, empty without one.
func partialWAL(queue string) (string, error) {
	entries, err := os.ReadDir(queue)
	if err != nil {
		return "", err
	}
	name := ""
	for _, entry := range entries {
		if !entry.IsDir() && partialWALPattern.MatchString(entry.Name()) && entry.Name() > name {
			name = entry.Name()
		}
	}
	return name, nil
}

// upload stores one WAL file of a spool folder, compressed and encrypted, and answers its record.
func (u *walUploader) upload(ctx context.Context, store *blob.Store, generation int, queue, fileName string) (walMetadata, error) {
	file, err := os.Open(filepath.Join(queue, fileName))
	if err != nil {
		return walMetadata{}, err
	}
	defer file.Close()
	var history bytes.Buffer
	source := io.Reader(io.LimitReader(file, walSegmentBytes))
	if strings.HasSuffix(fileName, ".history") {
		source = io.TeeReader(source, &history)
	}
	objectKey := u.objectKey(generation, fileName)
	artifactID := uuid.NewSHA1(uuid.NameSpaceURL, []byte(objectKey))
	result, err := putCompressedEncrypted(ctx, store, artifactID, objectKey, u.spec.RecoveryKey, source, walCompression...)
	if err != nil {
		return walMetadata{}, err
	}
	return newWALMetadata(u.spec, generation, fileName, objectKey, result, u.now().UTC(), history.Bytes())
}

// record stores a WAL file's signed record, which makes it part of the archive.
func (u *walUploader) record(ctx context.Context, store *blob.Store, metadata walMetadata) error {
	signed, err := signWALMetadata(metadata, u.spec.RecoveryKey)
	if err != nil || store.PutSmall(ctx, metadata.ObjectKey+walMetadataSuffix, signed, "application/json") != nil {
		return errors.New("commit WAL metadata")
	}
	if metadata.Generation == u.spec.WAL.Generation {
		u.confirmer.record(metadata)
	}
	return nil
}
