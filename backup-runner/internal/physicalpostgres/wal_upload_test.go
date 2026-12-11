// SPDX-License-Identifier: Apache-2.0

package physicalpostgres

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

// recordedFiles are the files the archive has a record of, in the order of their names.
func (s *testStream) recordedFiles() []string {
	var names []string
	for _, key := range s.backend.Keys() {
		if name, found := strings.CutSuffix(filepath.Base(key), walMetadataSuffix); found {
			names = append(names, name)
		}
	}
	return names
}

func spooledStream(t *testing.T, names ...string) (*testClock, *testStream) {
	t.Helper()
	clock := newTestClock("2026-07-18T12:00:00Z")
	stream := newTestStream(t, clock, 1)
	stream.writeCredential(t, "key-1", clock.now().Add(time.Hour))
	for _, name := range names {
		stream.writeSegment(t, 1, name, []byte("the WAL of "+name))
	}
	return clock, stream
}

func TestNothingIsRecordedAfterASegmentThatFailedToUpload(t *testing.T) {
	t.Parallel()
	segments := []string{"000000010000000000000003", "000000010000000000000004", "000000010000000000000005",
		"000000010000000000000006", "000000010000000000000007"}
	_, stream := spooledStream(t, append(segments, "000000010000000000000008.partial")...)
	refused := errors.New("the storage refused the request")
	stream.put = func(key string) error {
		if strings.Contains(key, segments[1]) {
			return refused
		}
		return nil
	}
	if err := stream.uploader.pass(context.Background()); err == nil {
		t.Fatal("a pass with a failed upload succeeded")
	}
	if got := stream.recordedFiles(); !slices.Equal(got, segments[:1]) {
		t.Fatalf("the archive holds %v, want only what precedes the failed segment", got)
	}
	for _, name := range segments[1:] {
		if _, err := os.Stat(filepath.Join(stream.root, "1", name)); err != nil {
			t.Fatalf("%s left the spool before it was archived", name)
		}
	}

	stream.put = nil
	if err := stream.uploader.pass(context.Background()); err != nil {
		t.Fatal(err)
	}
	if got := stream.recordedFiles(); !slices.Equal(got, append(segments, "000000010000000000000008.partial")) {
		t.Fatalf("the next pass left the archive with %v", got)
	}
}

func TestTheSegmentInProgressWaitsForTheFinishedOnes(t *testing.T) {
	t.Parallel()
	_, stream := spooledStream(t, "000000010000000000000003", "000000010000000000000004.partial")
	var finishing sync.Once
	stream.put = func(string) error {
		// While the pass uploads, the database finishes two more segments.
		finishing.Do(func() {
			queue := filepath.Join(stream.root, "1")
			if err := os.Rename(filepath.Join(queue, "000000010000000000000004.partial"), filepath.Join(queue, "000000010000000000000004")); err != nil {
				t.Error(err)
			}
			stream.writeSegment(t, 1, "000000010000000000000005", []byte("finished meanwhile"))
			stream.writeSegment(t, 1, "000000010000000000000006.partial", []byte("in progress"))
		})
		return nil
	}
	if err := stream.uploader.pass(context.Background()); err != nil {
		t.Fatal(err)
	}
	if got := stream.recordedFiles(); !slices.Equal(got, []string{"000000010000000000000003"}) {
		t.Fatalf("the archive holds %v, want no segment in progress ahead of two finished ones", got)
	}
	if err := stream.uploader.pass(context.Background()); err != nil {
		t.Fatal(err)
	}
	want := []string{"000000010000000000000003", "000000010000000000000004", "000000010000000000000005", "000000010000000000000006.partial"}
	if got := stream.recordedFiles(); !slices.Equal(got, want) {
		t.Fatalf("the archive holds %v, want %v", got, want)
	}
}

func TestSegmentsUploadSideBySideAndAreRecordedInOrder(t *testing.T) {
	t.Parallel()
	segments := []string{"000000010000000000000003", "000000010000000000000004", "000000010000000000000005",
		"000000010000000000000006", "000000010000000000000007", "000000010000000000000008"}
	_, stream := spooledStream(t, segments...)
	var mu sync.Mutex
	var recorded []string
	others := make(chan struct{})
	uploaded := 0
	stream.put = func(key string) error {
		mu.Lock()
		if name, found := strings.CutSuffix(filepath.Base(key), walMetadataSuffix); found {
			recorded = append(recorded, name)
		}
		if strings.HasSuffix(key, ".part000001") && !strings.Contains(key, segments[0]) {
			if uploaded++; uploaded == walUploadsAtOnce-1 {
				close(others)
			}
		}
		mu.Unlock()
		if strings.HasSuffix(key, segments[0]+".part000001") {
			// The first segment is the last of its group to arrive.
			select {
			case <-others:
			case <-time.After(10 * time.Second):
				return errors.New("no other segment uploaded beside the first")
			}
			mu.Lock()
			defer mu.Unlock()
			if len(recorded) > 0 || uploaded > walUploadsAtOnce-1 {
				return errors.New("a segment was recorded, or one too many uploaded, before the first")
			}
		}
		return nil
	}
	if err := stream.uploader.pass(context.Background()); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(recorded, segments) {
		t.Fatalf("recorded %v, want the segments in order", recorded)
	}
}

func TestARecordSaysUntilWhenTheArchiveHoldsEveryCommit(t *testing.T) {
	t.Parallel()
	commits := map[string]time.Time{
		"000000010000000000000003":         mustTime("2026-07-18T11:59:00Z"),
		"000000010000000000000005.partial": mustTime("2026-07-18T11:59:30Z"),
	}
	clock, stream := spooledStream(t, "000000010000000000000003", "000000010000000000000004", "000000010000000000000005.partial")
	stream.uploader.content = func(_ context.Context, queue, fileName string) walContent {
		if queue != filepath.Join(stream.root, "1") {
			t.Errorf("read the last commit of %s in %s", fileName, queue)
		}
		return walContent{lastCommit: commits[fileName]}
	}
	if err := stream.uploader.pass(context.Background()); err != nil {
		t.Fatal(err)
	}
	for name, want := range map[string]string{
		"000000010000000000000003": "2026-07-18T11:59:00Z",
		// No transaction committed in it, so the archive's last commit is still the earlier one.
		"000000010000000000000004":         "2026-07-18T11:59:00Z",
		"000000010000000000000005.partial": "2026-07-18T11:59:30Z",
	} {
		record := stream.record(t, 1, name)
		if !record.DataUntil.Equal(mustTime(want)) || !record.ReceivedAt.Equal(clock.now()) {
			t.Fatalf("%s is recorded until %s, received %s, want %s", name, record.DataUntil, record.ReceivedAt, want)
		}
	}
}

func TestTheLastCommitIsReadFromTheSegmentsTailAndThenFromAllOfIt(t *testing.T) {
	t.Parallel()
	bin, queue, work := t.TempDir(), t.TempDir(), t.TempDir()
	writeExecutable(t, filepath.Join(bin, "pg_waldump"), `#!/bin/sh
echo "$TZ $@" >> "$(dirname "$0")/runs"
case "$*" in *--start=0/04000000*)
  echo "rmgr: Transaction len (rec/tot):     34/    34, tx:        755, lsn: 0/04000110, prev 0/040000D0, desc: COMMIT 2026-07-18 11:59:58.123456 UTC"
  echo "rmgr: Transaction len (rec/tot):     34/    34, tx:        756, lsn: 0/04000210, prev 0/040000D0, desc: COMMIT 2026-07-18 11:59:59.5 UTC; inval msgs: catcache 80"
esac
echo "pg_waldump: error: could not read the record that continues in the next segment" >&2
exit 1
`)
	read := contentOf(filepath.Join(bin, "pg_waldump"), work)
	lastCommit := func(ctx context.Context, queue, fileName string) time.Time {
		return read(ctx, queue, fileName).lastCommit
	}
	want := mustTime("2026-07-18T11:59:59.5Z")
	if got := lastCommit(context.Background(), queue, "000000010000000000000004"); !got.Equal(want) {
		t.Fatalf("the last commit was at %s, want %s", got, want)
	}
	runs, _ := os.ReadFile(filepath.Join(bin, "runs"))
	if lines := strings.Split(strings.TrimSpace(string(runs)), "\n"); len(lines) != 2 ||
		!strings.Contains(lines[0], "--start=0/04F00000 --end=0/05000000") ||
		lines[1] != "UTC --path="+queue+" --timeline=1 --start=0/04000000 --end=0/05000000 --rmgr=Transaction" {
		t.Fatalf("pg_waldump ran as:\n%s", runs)
	}

	// A segment in progress is read under the name it gets once it is finished.
	if err := os.Remove(filepath.Join(bin, "runs")); err != nil {
		t.Fatal(err)
	}
	if got := lastCommit(context.Background(), queue, "000000010000000000000004.partial"); !got.Equal(want) {
		t.Fatalf("the last commit of the segment in progress was at %s, want %s", got, want)
	}
	runs, _ = os.ReadFile(filepath.Join(bin, "runs"))
	if strings.Count(string(runs), "\n") != 1 || !strings.Contains(string(runs), "--path="+work+"/segment-") {
		t.Fatalf("pg_waldump ran as:\n%s", runs)
	}
	if left, _ := os.ReadDir(work); len(left) != 0 {
		t.Fatalf("reading the segment in progress left %v", left)
	}
	if got := lastCommit(context.Background(), queue, "000000010000000000000009"); !got.IsZero() {
		t.Fatalf("a segment without a commit has its last at %s", got)
	}
}
