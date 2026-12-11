// SPDX-License-Identifier: Apache-2.0

package physicalpostgres

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/fastploy/fastploy/backup-runner/internal/blob"
	"github.com/fastploy/fastploy/backup-runner/internal/run"
)

// archiveCase is one case of testdata/wal-archives.json, which src/server/backups/wal-archive.utils.unit.spec.ts
// reads too.
type archiveCase struct {
	Name string                      `json:"name"`
	Tip  run.PhysicalRestoreArtifact `json:"tip"`
	// Files are the archive's records.
	Files []struct {
		Name           string    `json:"name"`
		ReceivedAt     time.Time `json:"receivedAt"`
		DataUntil      time.Time `json:"dataUntil"`
		ParentTimeline uint32    `json:"parentTimeline"`
		SwitchLSN      string    `json:"switchLsn"`
		ReachedLSN     string    `json:"reachedLsn"`
	} `json:"files"`
	// Holds are places in the database's WAL, and whether a restore from the Backup replays everything before them.
	Holds []struct {
		TimelineID uint32 `json:"timelineId"`
		LSN        string `json:"lsn"`
		Held       bool   `json:"held"`
	} `json:"holds"`
	Usable    []string  `json:"usable"`
	Histories []string  `json:"histories"`
	Until     time.Time `json:"until"`
	Missing   *struct {
		Segment string    `json:"segment"`
		Since   time.Time `json:"since"`
	} `json:"missing"`
}

func TestTheUsableWALEndsAtTheFirstMissingSegment(t *testing.T) {
	t.Parallel()
	body, err := os.ReadFile(filepath.Join("testdata", "wal-archives.json"))
	if err != nil {
		t.Fatal(err)
	}
	var cases []archiveCase
	if err := json.Unmarshal(body, &cases); err != nil || len(cases) == 0 {
		t.Fatalf("read the archive cases: %v", err)
	}
	for _, archived := range cases {
		t.Run(archived.Name, func(t *testing.T) {
			t.Parallel()
			records := make([]walMetadata, 0, len(archived.Files))
			for _, file := range archived.Files {
				timeline, _ := strconv.ParseUint(file.Name[:8], 16, 32)
				records = append(records, walMetadata{Version: walMetadataVersion, FileName: file.Name,
					Partial: strings.HasSuffix(file.Name, ".partial"), TimelineID: uint32(timeline),
					ParentTimeline: file.ParentTimeline, SwitchLSN: file.SwitchLSN,
					ReachedLSN: file.ReachedLSN, ReceivedAt: file.ReceivedAt, DataUntil: file.DataUntil})
			}
			usable, err := selectUsableWAL(records, archived.Tip)
			if err != nil {
				t.Fatal(err)
			}
			if got := fileNames(usable.segments); !slices.Equal(got, archived.Usable) {
				t.Fatalf("usable WAL = %v, want %v", got, archived.Usable)
			}
			if got := fileNames(usable.histories); !slices.Equal(got, archived.Histories) {
				t.Fatalf("histories = %v, want %v", got, archived.Histories)
			}
			if !usable.until().Equal(archived.Until) {
				t.Fatalf("usable until %s, want %s", usable.until(), archived.Until)
			}
			switch {
			case (usable.missing == nil) != (archived.Missing == nil):
				t.Fatalf("missing = %#v, want %#v", usable.missing, archived.Missing)
			case usable.missing != nil && (usable.missing.name != archived.Missing.Segment || !usable.missing.since.Equal(archived.Missing.Since)):
				t.Fatalf("missing = %#v, want %#v", usable.missing, archived.Missing)
			}
			for _, place := range archived.Holds {
				lsn, err := parseLSN(place.LSN)
				if err != nil {
					t.Fatal(err)
				}
				if held := usable.holds(archived.Tip, walPosition{timeline: place.TimelineID, lsn: lsn}); held != place.Held {
					t.Fatalf("holds %s of timeline %d: %v, want %v", place.LSN, place.TimelineID, held, place.Held)
				}
			}
		})
	}
}

func fileNames(records []walMetadata) []string {
	var names []string
	for _, record := range records {
		names = append(names, record.FileName)
	}
	return names
}

func TestAMissingSegmentIsAHoleOnceItNoLongerComes(t *testing.T) {
	t.Parallel()
	since := mustTime("2026-07-18T12:00:00Z")
	lagging := usableWAL{missing: &missingWAL{name: "000000010000000000000004", since: since}}
	if lagging.holed(since.Add(walCatchUpLimit)) || !lagging.holed(since.Add(walCatchUpLimit+time.Second)) {
		t.Fatalf("a segment missing since %s is not a hole exactly from %s on", since, walCatchUpLimit)
	}
	if (usableWAL{}).holed(since) {
		t.Fatal("an archive without a missing segment has a hole")
	}
}

func TestARestoreToATimeIsRefusedBeyondTheUsableWAL(t *testing.T) {
	t.Parallel()
	usable := usableWAL{segments: []walMetadata{
		{FileName: "000000010000000000000004", DataUntil: mustTime("2026-07-18T12:01:00Z")},
		// A segment without a commit in it.
		{FileName: "000000010000000000000005"},
	}}
	if target, complete, err := recoveryTarget("2026-07-18T12:00:30Z", usable, time.Time{}); err != nil || target == nil || !target.Equal(mustTime("2026-07-18T12:00:30Z")) || !complete.Equal(*target) {
		t.Fatalf("a time the WAL reaches: %v, %s, %v", target, complete, err)
	}
	for _, requested := range []string{"", "2026-07-18T12:01:00Z"} {
		if target, _, err := recoveryTarget(requested, usable, time.Time{}); err != nil || target != nil {
			t.Fatalf("recoveryTarget(%q) = %v, %v, want the end of the WAL", requested, target, err)
		}
	}
	_, _, err := recoveryTarget("2026-07-18T12:02:00Z", usable, time.Time{})
	if err == nil || errors.Is(err, ErrWALHole) || !strings.Contains(err.Error(), "2026-07-18T12:01:00Z") {
		t.Fatalf("a time beyond the WAL: %v, want it refused with the time it reaches", err)
	}
	usable.missing = &missingWAL{name: "000000010000000000000006"}
	if _, _, err := recoveryTarget("2026-07-18T12:02:00Z", usable, time.Time{}); !errors.Is(err, ErrWALHole) || !strings.Contains(err.Error(), "000000010000000000000006") {
		t.Fatalf("a time beyond a hole: %v, want the missing segment", err)
	}
	if _, _, err := recoveryTarget("2026-07-18T12:02:00Z", usableWAL{}, time.Time{}); err == nil {
		t.Fatal("a time after a Backup without WAL was accepted")
	}
}

// archivedStream is a stream that archived its first segments, and the archive a restore from a Backup that ended in
// segment 2 reads.
func archivedStream(t *testing.T, names ...string) (*testStream, *walArchive) {
	t.Helper()
	clock := newTestClock("2026-07-18T12:00:00Z")
	stream := newTestStream(t, clock, 1)
	stream.writeCredential(t, "key-1", clock.now().Add(time.Hour))
	stream.uploader.content = func(_ context.Context, _, fileName string) walContent {
		_, number, _ := parseWALFileName(strings.TrimSuffix(fileName, ".partial"))
		return walContent{lastCommit: mustTime("2026-07-18T11:00:00Z").Add(time.Duration(number) * time.Minute)}
	}
	for _, name := range names {
		stream.writeSegment(t, 1, name, []byte("the WAL of "+name))
	}
	if err := stream.uploader.pass(context.Background()); err != nil {
		t.Fatal(err)
	}
	spec := stream.spec
	spec.PhysicalRestore = &run.PhysicalRestore{IncludeWAL: true, WALObjectPrefix: spec.WAL.ObjectPrefix + "/1",
		Artifacts: []run.PhysicalRestoreArtifact{{TimelineID: "1", WALEnd: "0/02000120"}}}
	store, err := blob.NewStore(stream.backend, blob.Options{})
	if err != nil {
		t.Fatal(err)
	}
	return stream, newWALArchive(spec, store)
}

func TestARestoreReplaysTheArchiveUpToALostOrDamagedSegment(t *testing.T) {
	t.Parallel()
	third, fourth, fifth := "000000010000000000000003", "000000010000000000000004", "000000010000000000000005"
	key := func(stream *testStream, name string) string { return stream.uploader.objectKey(1, name) }
	for name, lose := range map[string]func(*testStream){
		"its object is gone": func(s *testStream) {
			_ = s.backend.DeleteObjects(context.Background(), []string{key(s, fourth) + ".part000001"})
		},
		"its object was cut short": func(s *testStream) {
			body, _ := s.backend.Object(key(s, fourth) + ".part000001")
			_ = s.backend.PutObject(context.Background(), key(s, fourth)+".part000001", body[:len(body)/2], "")
		},
		"its object was changed": func(s *testStream) {
			body, _ := s.backend.Object(key(s, fourth) + ".part000001")
			changed := slices.Clone(body)
			changed[len(changed)-1] ^= 1
			_ = s.backend.PutObject(context.Background(), key(s, fourth)+".part000001", changed, "")
		},
		"its record is gone": func(s *testStream) {
			_ = s.backend.DeleteObjects(context.Background(), []string{key(s, fourth) + walMetadataSuffix})
		},
		"its record was changed": func(s *testStream) {
			_ = s.backend.PutObject(context.Background(), key(s, fourth)+walMetadataSuffix, []byte("{}"), "")
		},
		"its record is another policy's": func(s *testStream) {
			record := s.record(t, 1, fourth)
			record.PolicyID = "policy-b"
			signed, _ := signWALMetadata(record, s.spec.RecoveryKey)
			_ = s.backend.PutObject(context.Background(), key(s, fourth)+walMetadataSuffix, signed, "")
		},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			stream, wal := archivedStream(t, third, fourth, fifth, "000000010000000000000006.partial")
			lose(stream)
			output, archive := t.TempDir(), filepath.Join(t.TempDir(), "wal")
			usable, target, _, err := restoreWAL(context.Background(), wal, output, archive)
			if err != nil || target != nil {
				t.Fatalf("restoreWAL = %v, %v", target, err)
			}
			if got := fileNames(usable.segments); !slices.Equal(got, []string{third}) || usable.missing == nil || usable.missing.name != fourth {
				t.Fatalf("the restore replays %v and misses %#v, want only %s", got, usable.missing, third)
			}
			if !usable.until().Equal(mustTime("2026-07-18T11:03:00Z")) {
				t.Fatalf("the WAL reaches %s, want the end of %s", usable.until(), third)
			}
			if _, err := os.Stat(filepath.Join(archive, fourth)); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("PostgreSQL finds the lost segment: %v", err)
			}
			if body, _ := os.ReadFile(filepath.Join(archive, third)); string(body) != "the WAL of "+third {
				t.Fatalf("the segment before the hole holds %q", body)
			}
			if _, err := os.Stat(filepath.Join(output, "recovery.signal")); err != nil {
				t.Fatal("the restore does not replay the WAL before the hole")
			}
		})
	}
}

func TestARestoreToATimeAfterADamagedSegmentIsRefused(t *testing.T) {
	t.Parallel()
	third, fourth := "000000010000000000000003", "000000010000000000000004"
	stream, wal := archivedStream(t, third, fourth)
	wal.spec.PhysicalRestore.RecoveryTargetTime = "2026-07-18T11:03:30Z"
	if err := stream.backend.PutObject(context.Background(), stream.uploader.objectKey(1, fourth)+".part000001", []byte("damaged"), ""); err != nil {
		t.Fatal(err)
	}
	if _, _, _, err := restoreWAL(context.Background(), wal, t.TempDir(), filepath.Join(t.TempDir(), "wal")); !errors.Is(err, ErrWALHole) {
		t.Fatalf("restoreWAL = %v, want the hole before the time", err)
	}
}

func TestARestoreWithNoWALAfterTheBackupRecoversItAsItWasTaken(t *testing.T) {
	t.Parallel()
	_, wal := archivedStream(t, "000000010000000000000001", "000000010000000000000002")
	output := t.TempDir()
	usable, target, _, err := restoreWAL(context.Background(), wal, output, filepath.Join(t.TempDir(), "wal"))
	if err != nil || target != nil || len(usable.segments) != 0 || usable.missing != nil {
		t.Fatalf("restoreWAL = %#v, %v, %v", usable, target, err)
	}
	if entries, _ := os.ReadDir(output); len(entries) != 0 {
		t.Fatalf("the Backup is armed to replay WAL the archive does not hold: %v", entries)
	}
}

func TestAStorageErrorIsNotTakenForALostSegment(t *testing.T) {
	t.Parallel()
	stream, wal := archivedStream(t, "000000010000000000000003", "000000010000000000000004")
	unreachable := errors.New("the storage cannot be reached")
	store, err := blob.NewStore(&unreadableBackend{Backend: stream.backend, suffix: "04.part000001", err: unreachable}, blob.Options{})
	if err != nil {
		t.Fatal(err)
	}
	wal.store = store
	if _, _, _, err := restoreWAL(context.Background(), wal, t.TempDir(), filepath.Join(t.TempDir(), "wal")); !errors.Is(err, unreachable) {
		t.Fatalf("restoreWAL = %v, want the storage's error", err)
	}
}

func TestASegmentInProgressWhoseStreamDiedWhileReplacingItIsStillRead(t *testing.T) {
	t.Parallel()
	partial := "000000010000000000000003.partial"
	stream, wal := archivedStream(t, partial)
	manifest, _ := stream.backend.Object(stream.uploader.objectKey(1, partial) + ".parts")
	stream.writeSegment(t, 1, partial, []byte("more WAL than the manifest knows"))
	if _, err := stream.uploader.upload(context.Background(), stream.store(t), 1, filepath.Join(stream.root, "1"), partial); err != nil {
		t.Fatal(err)
	}
	if err := stream.backend.PutObject(context.Background(), stream.uploader.objectKey(1, partial)+".parts", manifest, ""); err != nil {
		t.Fatal(err)
	}
	archive := filepath.Join(t.TempDir(), "wal")
	usable, _, _, err := restoreWAL(context.Background(), wal, t.TempDir(), archive)
	if err != nil || len(usable.segments) != 1 {
		t.Fatalf("restoreWAL = %#v, %v", usable, err)
	}
	if body, _ := os.ReadFile(filepath.Join(archive, strings.TrimSuffix(partial, ".partial"))); string(body) != "more WAL than the manifest knows" {
		t.Fatalf("the segment in progress holds %q", body)
	}
}
