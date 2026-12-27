// SPDX-License-Identifier: Apache-2.0

package physicalpostgres

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/fastploy/fastploy/backup-runner/internal/blob"
	"github.com/fastploy/fastploy/backup-runner/internal/blob/blobtest"
	"github.com/fastploy/fastploy/backup-runner/internal/run"
)

func TestTheUploaderStoresFinishedSegmentsAndTheOneInProgress(t *testing.T) {
	t.Parallel()
	clock := newTestClock("2026-07-18T12:00:00Z")
	stream := newTestStream(t, clock, 1)
	stream.writeCredential(t, "key-1", clock.now().Add(time.Hour))
	finalized, partial := "000000010000000000000003", "000000010000000000000004.partial"
	stream.writeSegment(t, 1, finalized, bytes.Repeat([]byte("wal"), 100))
	stream.writeSegment(t, 1, partial, []byte("in progress"))
	if err := stream.uploader.pass(context.Background()); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(stream.root, "1", finalized)); !os.IsNotExist(err) {
		t.Fatal("finalized WAL remained in queue after committed upload")
	}
	if _, err := os.Stat(filepath.Join(stream.root, "1", partial)); err != nil {
		t.Fatal("the segment in progress was removed from the spool")
	}
	record := stream.record(t, 1, finalized)
	if record.FileName != finalized || record.Generation != 1 || record.Partial {
		t.Fatalf("invalid committed WAL metadata: %#v", record)
	}
	if record := stream.record(t, 1, partial); !record.Partial || record.StartLSN != "0/04000000" {
		t.Fatalf("invalid partial WAL metadata: %#v", record)
	}
}

func TestTheSegmentInProgressIsUploadedOnceAnIntervalWhileItChanges(t *testing.T) {
	t.Parallel()
	clock := newTestClock("2026-07-18T12:00:00Z")
	stream := newTestStream(t, clock, 1)
	stream.writeCredential(t, "key-1", clock.now().Add(time.Hour))
	partial := "000000010000000000000004.partial"
	stream.writeSegment(t, 1, partial, []byte("first"))
	if err := stream.uploader.pass(context.Background()); err != nil {
		t.Fatal(err)
	}
	stream.writeSegment(t, 1, partial, []byte("second"))
	clock.advance(59 * time.Second)
	if err := stream.uploader.pass(context.Background()); err != nil {
		t.Fatal(err)
	}
	if got := stream.read(t, 1, partial); got != "first" {
		t.Fatalf("the segment in progress was uploaded again before its interval passed: %q", got)
	}
	clock.advance(time.Second)
	if err := stream.uploader.pass(context.Background()); err != nil {
		t.Fatal(err)
	}
	if got := stream.read(t, 1, partial); got != "second" {
		t.Fatalf("the segment in progress holds %q, want its newest content", got)
	}
}

func TestTheSegmentInProgressGoesAtOnceWhenTheDatabaseStops(t *testing.T) {
	t.Parallel()
	clock := newTestClock("2026-07-18T12:00:00Z")
	stream := newTestStream(t, clock, 1)
	stream.writeCredential(t, "key-1", clock.now().Add(time.Hour))
	partial := "000000010000000000000004.partial"
	stream.writeSegment(t, 1, partial, []byte("running"))
	stream.pass(t)
	stream.writeSegment(t, 1, partial, []byte("running, stopped"))
	clock.advance(time.Second)

	fail := errors.New("the storage does not answer")
	stream.put = func(string) error { return fail }
	stream.uploader.hurry()
	if err := stream.uploader.pass(context.Background()); err == nil {
		t.Fatal("an upload the storage refused passed")
	}
	stream.put = nil
	clock.advance(time.Second)
	stream.pass(t)
	if got := stream.read(t, 1, partial); got != "running, stopped" {
		t.Fatalf("the archive holds %q, want the database's last WAL", got)
	}
	written := stream.backend.Writes()
	stream.writeSegment(t, 1, partial, []byte("running, stopped, started"))
	clock.advance(time.Second)
	stream.pass(t)
	if stream.backend.Writes() != written {
		t.Fatal("the segment in progress did not wait for its interval again")
	}
}

// Storages charge for requests, and a stream writes for as long as its database lives: a month of a database that
// always writes takes about 173,000 requests, at 5 dollars a million less than a dollar.
func TestADatabaseThatAlwaysWritesTakesFourRequestsAMinute(t *testing.T) {
	t.Parallel()
	partial := "000000010000000000000004.partial"
	clock, stream, _ := streamedDatabase(t, "0/04000200", map[string]string{partial: "0/04000200"}, partial)
	stream.pass(t)
	before := stream.backend.Writes()
	const minutes = 10
	for second := 1; second <= minutes*60; second++ {
		clock.advance(time.Second)
		stream.writeSegment(t, 1, partial, []byte(strconv.Itoa(second)))
		stream.pass(t)
	}
	if writes := stream.backend.Writes() - before; writes > 4*minutes {
		t.Fatalf("%d minutes took %d requests, want at most %d", minutes, writes, 4*minutes)
	}
}

func TestWALSpoolsWhileTheCredentialIsExpiredAndUploadsOnceAFreshOneArrives(t *testing.T) {
	t.Parallel()
	clock := newTestClock("2026-07-18T12:00:00Z")
	stream := newTestStream(t, clock, 1)
	segment := "000000010000000000000003"
	stream.writeSegment(t, 1, segment, []byte("before the credential"))
	if err := stream.uploader.pass(context.Background()); err == nil {
		t.Fatal("WAL was uploaded before any credential arrived")
	}
	stream.writeCredential(t, "key-1", clock.now().Add(10*time.Second))
	if err := stream.uploader.pass(context.Background()); err == nil {
		t.Fatal("WAL was uploaded with a credential about to expire")
	}
	if _, err := os.Stat(filepath.Join(stream.root, "1", segment)); err != nil {
		t.Fatal("WAL left the spool while it could not be uploaded")
	}
	if len(stream.backend.Keys()) != 0 {
		t.Fatalf("objects were stored without a usable credential: %v", stream.backend.Keys())
	}
	if _, err := os.Stat(filepath.Join(stream.root, ".health")); err != nil {
		t.Fatal("a stream waiting for its credential was not healthy")
	}
	stream.writeCredential(t, "key-2", clock.now().Add(time.Hour))
	if err := stream.uploader.pass(context.Background()); err != nil {
		t.Fatal(err)
	}
	stream.record(t, 1, segment)
	if got := stream.keysUsed(); strings.Join(got, ",") != "key-2" {
		t.Fatalf("uploaded with %v, want the fresh credential only", got)
	}
}

func TestRotatingTheCredentialLeavesNoGap(t *testing.T) {
	t.Parallel()
	clock := newTestClock("2026-07-18T12:00:00Z")
	stream := newTestStream(t, clock, 1)
	stream.writeCredential(t, "key-1", clock.now().Add(time.Hour))
	segments := []string{"000000010000000000000003", "000000010000000000000004", "000000010000000000000005"}
	for index, segment := range segments {
		if index == 1 {
			stream.writeCredential(t, "key-2", clock.now().Add(2*time.Hour))
		}
		stream.writeSegment(t, 1, segment, []byte(segment))
		if err := stream.uploader.pass(context.Background()); err != nil {
			t.Fatal(err)
		}
		clock.advance(time.Second)
	}
	records := make([]walMetadata, 0, len(segments))
	for _, segment := range segments {
		records = append(records, stream.record(t, 1, segment))
	}
	tip := run.PhysicalRestoreArtifact{TimelineID: "1", WALEnd: "0/02000010"}
	if usable, err := selectUsableWAL(records, tip); err != nil || len(usable.segments) != 3 || usable.missing != nil {
		t.Fatalf("the WAL across the rotation is not one run: %#v %v", usable, err)
	}
	if got := stream.keysUsed(); strings.Join(got, ",") != "key-1,key-2" {
		t.Fatalf("uploaded with %v, want the first credential and then the rotated one", got)
	}
}

func TestACredentialForAnotherPolicyIsNotUsed(t *testing.T) {
	t.Parallel()
	clock := newTestClock("2026-07-18T12:00:00Z")
	stream := newTestStream(t, clock, 1)
	stream.writeCredentialFor(t, "organizations/org-a/backup-policies/policy-b/runs/wal/", "key-1", clock.now().Add(time.Hour))
	stream.writeSegment(t, 1, "000000010000000000000003", []byte("wal"))
	if err := stream.uploader.pass(context.Background()); err == nil || len(stream.keysUsed()) != 0 {
		t.Fatal("a credential reaching another policy's WAL was used")
	}
}

func TestAnEndedGenerationIsUploadedToItsEndAndLeavesTheSpool(t *testing.T) {
	t.Parallel()
	clock := newTestClock("2026-07-18T12:00:00Z")
	stream := newTestStream(t, clock, 2)
	stream.writeCredential(t, "key-1", clock.now().Add(time.Hour))
	stream.writeSegment(t, 1, "000000010000000000000003", []byte("finished"))
	stream.writeSegment(t, 1, "000000010000000000000004.partial", []byte("last"))
	stream.writeSegment(t, 2, "000000020000000000000004.partial", []byte("new"))
	stream.writeSegment(t, 3, "000000020000000000000009", []byte("a newer stream's"))
	if err := stream.uploader.pass(context.Background()); err != nil {
		t.Fatal(err)
	}
	stream.record(t, 1, "000000010000000000000003")
	if record := stream.record(t, 1, "000000010000000000000004.partial"); record.Generation != 1 {
		t.Fatalf("the ended generation's last segment was recorded in generation %d", record.Generation)
	}
	if _, err := os.Stat(filepath.Join(stream.root, "1")); !os.IsNotExist(err) {
		t.Fatal("the ended generation stayed in the spool")
	}
	stream.record(t, 2, "000000020000000000000004.partial")
	if _, err := os.Stat(filepath.Join(stream.root, "3", "000000020000000000000009")); err != nil {
		t.Fatal("a newer generation's WAL was taken by an older stream")
	}
}

func TestASecondStreamWaitsForTheSpoolsLock(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	unlock, err := lockWALQueue(context.Background(), root)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 1500*time.Millisecond)
	defer cancel()
	if _, err := lockWALQueue(ctx, root); err == nil {
		t.Fatal("a second stream took the spool another holds")
	}
	unlock()
	second, err := lockWALQueue(context.Background(), root)
	if err != nil {
		t.Fatal(err)
	}
	second()
}

func TestWALMetadataAuthenticationRejectsChanges(t *testing.T) {
	t.Parallel()
	spec := physicalTestSpec()
	metadata, err := newWALMetadata(
		spec,
		1,
		"000000010000000000000003",
		spec.WAL.ObjectPrefix+"/1/000000010000000000000003",
		blob.PutResult{Size: 120, SHA256: "13e740d93dfe0ba45f62c9f8d05a13231b9e35ae5d7c5fc7a9be07c55d79ec8a"},
		time.Date(2026, time.July, 18, 12, 0, 0, 0, time.UTC),
		nil,
	)
	if err != nil {
		t.Fatal(err)
	}
	body, err := signWALMetadata(metadata, spec.RecoveryKey)
	if err != nil {
		t.Fatal(err)
	}
	verified, err := verifyWALMetadata(body, spec.RecoveryKey)
	if err != nil {
		t.Fatal(err)
	}
	if verified.StartLSN != "0/03000000" || verified.EndLSN != "0/04000000" {
		t.Fatalf("unexpected WAL coordinates: %s - %s", verified.StartLSN, verified.EndLSN)
	}
	body[len(body)/2] ^= 1
	if _, err := verifyWALMetadata(body, spec.RecoveryKey); err == nil {
		t.Fatal("changed WAL metadata was accepted")
	}
}

func TestTimelineHistoryMetadataCapturesImmediateParent(t *testing.T) {
	t.Parallel()
	spec := physicalTestSpec()
	metadata, err := newWALMetadata(spec, 1, "00000003.history", spec.WAL.ObjectPrefix+"/1/00000003.history", blob.PutResult{}, time.Now(), []byte("1\t0/02000000\tfirst\n2\t0/03800000\tsecond\n"))
	if err != nil {
		t.Fatal(err)
	}
	if metadata.ParentTimeline != 2 || metadata.SwitchLSN != "0/03800000" {
		t.Fatalf("unexpected history metadata: %#v", metadata)
	}
}

func mustTime(value string) time.Time {
	result, _ := time.Parse(time.RFC3339, value)
	return result
}

func physicalTestSpec() run.Spec {
	prefix := "organizations/org-a/backup-policies/policy-a/runs/wal"
	return run.Spec{
		OrganizationID: "org-a", PolicyID: "policy-a", RecoveryKey: "recovery-key",
		WAL: &run.WAL{ObjectPrefix: prefix, SlotName: "fp_wal_policy_a", Generation: 1, UploadIntervalSeconds: 60},
	}
}

// The control plane deletes the WAL no kept Backup needs and checks each record's signature first
// (src/server/backups/backup-storage.service.ts); this record is what both sides read.
func TestWALRecordFixtureIsWhatTheRunnerSigns(t *testing.T) {
	t.Parallel()
	spec := physicalTestSpec()
	metadata, err := newWALMetadata(
		spec,
		1,
		"000000010000000000000003",
		spec.WAL.ObjectPrefix+"/1/000000010000000000000003",
		blob.PutResult{Size: 120, SHA256: "13e740d93dfe0ba45f62c9f8d05a13231b9e35ae5d7c5fc7a9be07c55d79ec8a"},
		time.Date(2026, time.July, 18, 12, 0, 0, 0, time.UTC),
		nil,
	)
	if err != nil {
		t.Fatal(err)
	}
	metadata.DataUntil = time.Date(2026, time.July, 18, 11, 59, 58, 500_000_000, time.UTC)
	body, err := signWALMetadata(metadata, spec.RecoveryKey)
	if err != nil {
		t.Fatal(err)
	}
	wantFixture(t, "wal-record.golden", body)
}

func wantFixture(t *testing.T, name string, body []byte) {
	t.Helper()
	fixture := filepath.Join("testdata", name)
	if os.Getenv("FP_UPDATE_FIXTURES") == "1" {
		if err := os.WriteFile(fixture, body, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	kept, err := os.ReadFile(fixture)
	if err != nil {
		t.Fatal(err)
	}
	if string(kept) != string(body) {
		t.Fatalf("the fixture %s is not what the runner signs:\n%s\n%s", name, kept, body)
	}
}

func TestARestoreReplacesEarlierRecoverySettings(t *testing.T) {
	t.Parallel()
	data := t.TempDir()
	earlier := "# Do not edit this file manually!\nwork_mem = '8MB'\nrestore_command = 'cp /old/%f %p'\n" +
		"recovery_target_time = '2026-01-01 00:00:00+00'\n"
	if err := os.WriteFile(filepath.Join(data, "postgresql.auto.conf"), []byte(earlier), 0o600); err != nil {
		t.Fatal(err)
	}
	target := mustTime("2026-07-18T12:00:00Z")
	if err := armRecovery(data, "/volume/.fastploy-wal", &target); err != nil {
		t.Fatal(err)
	}
	body, _ := os.ReadFile(filepath.Join(data, "postgresql.auto.conf"))
	want := "# Do not edit this file manually!\nwork_mem = '8MB'\n" +
		"restore_command = 'cp /volume/.fastploy-wal/%f %p'\nrecovery_target_action = 'promote'\n" +
		"recovery_target_timeline = 'latest'\nrecovery_target_time = '2026-07-18 12:00:00+00'\n"
	if string(body) != want {
		t.Fatalf("postgresql.auto.conf is\n%s\nwant\n%s", body, want)
	}
	if _, err := os.Stat(filepath.Join(data, "recovery.signal")); err != nil {
		t.Fatal("recovery was not armed")
	}
	if err := rewriteAutoConf(data, recoverySettings, ""); err != nil {
		t.Fatal(err)
	}
	body, _ = os.ReadFile(filepath.Join(data, "postgresql.auto.conf"))
	if string(body) != "# Do not edit this file manually!\nwork_mem = '8MB'\n" {
		t.Fatalf("the recovery settings stayed after the recovery: %s", body)
	}
}

func TestTheRecoveryLogSaysWhereTheReplayEnded(t *testing.T) {
	t.Parallel()
	var log recoveryLog
	lines := []string{
		"2026-07-18 12:00:00.000 UTC [10] LOG:  starting archive recovery",
		"2026-07-18 12:00:01.000 UTC [10] LOG:  recovery stopping before commit of transaction 812, time 2026-07-18 11:59:59.5+00",
		"2026-07-18 12:00:01.000 UTC [10] LOG:  redo done at 0/3A0001F8 system usage: CPU: user: 0.00 s",
		"2026-07-18 12:00:01.000 UTC [10] LOG:  last completed transaction was at log time 2026-07-18 11:59:58.123456+00",
		"2026-07-18 12:00:01.000 UTC [10] LOG:  selected new timeline ID: 2",
		"2026-07-18 12:00:01.100 UTC [1] LOG:  database system is ready to accept connections",
	}
	for _, line := range lines {
		_, _ = log.Write([]byte(line[:10]))
		_, _ = log.Write([]byte(line[10:] + "\n"))
	}
	state := log.snapshot()
	if !state.ready || state.result.RecoveredLSN != "0/3A0001F8" || state.result.RecoveredTimeline != "2" {
		t.Fatalf("unexpected recovery state: %#v", state)
	}
	if !state.result.RecoveredAt.Equal(time.Date(2026, 7, 18, 11, 59, 58, 123456000, time.UTC)) {
		t.Fatalf("last transaction at %s", state.result.RecoveredAt)
	}
}

// testClock is a clock the tests move by hand.
type testClock struct {
	mu      sync.Mutex
	current time.Time
}

func newTestClock(value string) *testClock { return &testClock{current: mustTime(value)} }

func (c *testClock) now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.current
}

func (c *testClock) advance(by time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.current = c.current.Add(by)
}

// testStream is a WAL stream's spool and storage: one bucket, reached with whichever key its credential file holds.
type testStream struct {
	spec       run.Spec
	root       string
	credential string
	backend    *blobtest.Backend
	uploader   *walUploader
	// put, when set, is called before each object is stored, and fails the request with its error.
	put  func(key string) error
	mu   sync.Mutex
	keys []string
}

func newTestStream(t *testing.T, clock *testClock, generation int) *testStream {
	t.Helper()
	stream := &testStream{spec: physicalTestSpec(), root: t.TempDir(), backend: blobtest.New()}
	stream.credential = filepath.Join(t.TempDir(), "credential.json")
	stream.spec.WAL.Generation = generation
	stream.spec.WAL.CredentialFile = stream.credential
	factory := func(credential WALCredential) (blob.Backend, error) {
		stream.mu.Lock()
		defer stream.mu.Unlock()
		stream.keys = append(stream.keys, credential.AccessKeyID)
		return &hookedBackend{Backend: stream.backend, stream: stream}, nil
	}
	stream.uploader = newWALUploader(stream.spec, newWALStorage(stream.spec, factory, clock.now), stream.root, clock.now)
	return stream
}

// hookedBackend asks the stream's put hook before it stores an object.
type hookedBackend struct {
	*blobtest.Backend
	stream *testStream
}

func (b *hookedBackend) PutObject(ctx context.Context, key string, data []byte, contentType string) error {
	if b.stream.put != nil {
		if err := b.stream.put(key); err != nil {
			return err
		}
	}
	return b.Backend.PutObject(ctx, key, data, contentType)
}

func (b *hookedBackend) CompleteMultipart(ctx context.Context, key, uploadID string, parts []blob.CompletedPart) error {
	if b.stream.put != nil {
		if err := b.stream.put(key); err != nil {
			return err
		}
	}
	return b.Backend.CompleteMultipart(ctx, key, uploadID, parts)
}

// unreadableBackend fails reads of the objects whose key ends in suffix.
type unreadableBackend struct {
	blob.Backend
	suffix string
	err    error
}

func (b *unreadableBackend) OpenObject(ctx context.Context, key string) (io.ReadCloser, error) {
	if strings.HasSuffix(key, b.suffix) {
		return nil, b.err
	}
	return b.Backend.OpenObject(ctx, key)
}

func (s *testStream) store(t *testing.T) *blob.Store {
	t.Helper()
	store, err := blob.NewStore(s.backend, blob.Options{})
	if err != nil {
		t.Fatal(err)
	}
	return store
}

func (s *testStream) writeCredential(t *testing.T, key string, expiresAt time.Time) {
	t.Helper()
	s.writeCredentialFor(t, s.spec.WAL.ObjectPrefix+"/", key, expiresAt)
}

func (s *testStream) writeCredentialFor(t *testing.T, prefix, key string, expiresAt time.Time) {
	t.Helper()
	body, err := json.Marshal(WALCredential{Bucket: "backups", Endpoint: "https://storage.test", Region: "auto",
		Prefix: prefix, AccessKeyID: key, SecretAccessKey: "secret-" + key, SessionToken: "token", ExpiresAt: &expiresAt})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(s.credential, body, 0o600); err != nil {
		t.Fatal(err)
	}
}

func (s *testStream) writeSegment(t *testing.T, generation int, name string, body []byte) {
	t.Helper()
	directory := filepath.Join(s.root, strconv.Itoa(generation))
	if err := os.MkdirAll(directory, 0o700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(directory, name)
	if err := os.WriteFile(path, body, 0o600); err != nil {
		t.Fatal(err)
	}
	// A later write than the last one, as the file system clock may not tick between two in a test.
	later := time.Now().Add(time.Duration(len(body)) * time.Millisecond)
	if info, err := os.Stat(path); err == nil && !later.After(info.ModTime()) {
		later = info.ModTime().Add(time.Millisecond)
	}
	if err := os.Chtimes(path, later, later); err != nil {
		t.Fatal(err)
	}
}

func (s *testStream) record(t *testing.T, generation int, name string) walMetadata {
	t.Helper()
	store, err := blob.NewStore(s.backend, blob.Options{})
	if err != nil {
		t.Fatal(err)
	}
	key := s.uploader.objectKey(generation, name) + walMetadataSuffix
	body, err := store.ReadSmall(context.Background(), key)
	if err != nil {
		t.Fatalf("no record of %s in generation %d: %v", name, generation, err)
	}
	record, err := verifyWALMetadata(body, s.spec.RecoveryKey)
	if err != nil {
		t.Fatal(err)
	}
	return record
}

func (s *testStream) read(t *testing.T, generation int, name string) string {
	t.Helper()
	store, err := blob.NewStore(s.backend, blob.Options{})
	if err != nil {
		t.Fatal(err)
	}
	output := filepath.Join(t.TempDir(), name)
	if err := restoreWALObject(context.Background(), store.Open, s.spec.RecoveryKey, s.uploader.objectKey(generation, name), output); err != nil {
		t.Fatal(err)
	}
	body, _ := os.ReadFile(output)
	return string(body)
}

func (s *testStream) keysUsed() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]string(nil), s.keys...)
}

func TestAStreamStopsAtOnceWhenTheDatabaseRemovedWALItHadNotReceived(t *testing.T) {
	t.Parallel()
	for name, message := range map[string]string{
		"segment removed": `pg_receivewal: error: unexpected termination of replication stream: ERROR:  requested WAL segment 00000001000000000000005A has already been removed`,
		"slot invalidated": `pg_receivewal: error: could not send replication command "START_REPLICATION": ERROR:  can no longer access replication slot "fp_wal_a"
DETAIL:  This replication slot has been invalidated due to "wal_removed".`,
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			bin := t.TempDir()
			root := t.TempDir()
			queue := filepath.Join(root, "1")
			if err := os.MkdirAll(queue, 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(bin, "message"), []byte(message), 0o600); err != nil {
				t.Fatal(err)
			}
			writeExecutable(t, filepath.Join(bin, "pg_receivewal"), `#!/bin/sh
echo started >> "$(dirname "$0")/starts"
cat "$(dirname "$0")/message" >&2
exit 1
`)
			ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
			defer cancel()
			err := receiveWAL(ctx, walStreamTestSpec(), filepath.Join(bin, "pg_receivewal"), "", root, queue, func() {})
			if !errors.Is(err, ErrWALGap) {
				t.Fatalf("receiveWAL() = %v, want the WAL gap", err)
			}
			starts, _ := os.ReadFile(filepath.Join(bin, "starts"))
			if got := strings.Count(string(starts), "started"); got != 1 {
				t.Fatalf("pg_receivewal started %d times, want once: no restart brings removed WAL back", got)
			}
		})
	}
}

func TestALostSlotIsAGapOnlyOnceTheGenerationStreamed(t *testing.T) {
	t.Parallel()
	bin := t.TempDir()
	writeExecutable(t, filepath.Join(bin, "psql"), `#!/bin/sh
for last; do :; done
printf '%s\n' "$last" >> "$(dirname "$0")/queries"
case "$last" in
  "SELECT wal_status"*) echo lost ;;
esac
`)
	psql := filepath.Join(bin, "psql")
	database := walStreamTestSpec().Database
	queue := t.TempDir()

	// A new generation's stream makes the slot again: nothing of the generation was streamed yet.
	if err := ensureWALSlot(context.Background(), psql, "", database, "fp_wal_a", queue); err != nil {
		t.Fatalf("a new generation's stream: %v", err)
	}
	queries, _ := os.ReadFile(filepath.Join(bin, "queries"))
	if !strings.Contains(string(queries), "pg_drop_replication_slot") ||
		!strings.Contains(string(queries), "pg_create_physical_replication_slot") {
		t.Fatalf("the lost slot was not made again:\n%s", queries)
	}
	if _, err := os.Stat(filepath.Join(queue, walStreamedMarker)); err != nil {
		t.Fatalf("the generation is not marked streamed: %v", err)
	}

	// Once it streamed, a lost slot is a gap, and the slot is left for the next generation.
	if err := os.Remove(filepath.Join(bin, "queries")); err != nil {
		t.Fatal(err)
	}
	err := ensureWALSlot(context.Background(), psql, "", database, "fp_wal_a", queue)
	if !errors.Is(err, ErrWALGap) {
		t.Fatalf("ensureWALSlot() = %v, want the WAL gap", err)
	}
	queries, _ = os.ReadFile(filepath.Join(bin, "queries"))
	if strings.Contains(string(queries), "pg_drop_replication_slot") {
		t.Fatalf("the slot of a gap was dropped:\n%s", queries)
	}

	// A base backup has no spool folder: it makes a lost slot again.
	if err := ensureWALSlot(context.Background(), psql, "", database, "fp_wal_a", ""); err != nil {
		t.Fatalf("a base backup: %v", err)
	}
}

func TestADrainingStreamNeverOpensTheReplicationSlot(t *testing.T) {
	t.Parallel()
	marker := filepath.Join(t.TempDir(), walDrainingFile)
	if err := os.WriteFile(marker, nil, 0o444); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	streamed := false
	err := untilDraining(ctx, marker, time.Millisecond, func(context.Context) error {
		streamed = true
		return nil
	})
	if err != nil || streamed {
		t.Fatalf("a draining stream streamed: %v, %v", streamed, err)
	}
}

func TestAStreamToldToDrainLetsGoOfTheSlotAndKeepsUploading(t *testing.T) {
	t.Parallel()
	marker := filepath.Join(t.TempDir(), walDrainingFile)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	letGo := make(chan struct{})
	done := make(chan error, 1)
	go func() {
		done <- untilDraining(ctx, marker, time.Millisecond, func(streamCtx context.Context) error {
			if err := os.WriteFile(marker, nil, 0o444); err != nil {
				return err
			}
			<-streamCtx.Done()
			close(letGo)
			return errors.New("pg_receivewal stopped")
		})
	}()
	select {
	case <-letGo:
	case <-time.After(5 * time.Second):
		t.Fatal("the stream kept the slot after it was told to drain")
	}
	select {
	case err := <-done:
		t.Fatalf("the draining stream ended before its uploads: %v", err)
	case <-time.After(50 * time.Millisecond):
	}
	cancel()
	if err := <-done; err != nil {
		t.Fatal(err)
	}
}

func TestAStreamThatFailsWithoutDrainingSaysWhy(t *testing.T) {
	t.Parallel()
	failed := errors.New("pg_receivewal failed repeatedly")
	err := untilDraining(context.Background(), filepath.Join(t.TempDir(), walDrainingFile), time.Millisecond,
		func(context.Context) error { return failed })
	if !errors.Is(err, failed) {
		t.Fatalf("untilDraining = %v", err)
	}
}

func walStreamTestSpec() run.Spec {
	return run.Spec{
		Database: run.Database{Host: "db", Port: 5432, Name: "app", Username: "app", Password: "secret", Version: "18"},
		WAL:      &run.WAL{SlotName: "fp_wal_a", ObjectPrefix: "organizations/org-a/backup-policies/policy-a/wal", Generation: 1},
	}
}
