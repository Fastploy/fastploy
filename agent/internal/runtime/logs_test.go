package runtime

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

func entries(t *testing.T, data string) []v1.LogEntry {
	t.Helper()
	var out []v1.LogEntry
	for line := range strings.SplitSeq(strings.TrimSpace(data), "\n") {
		if line == "" {
			continue
		}
		var entry v1.LogEntry
		if err := v1.Decode([]byte(line), &entry); err != nil {
			t.Fatalf("%q: %v", line, err)
		}
		out = append(out, entry)
	}
	return out
}

func logs(entries []v1.LogEntry) []string {
	out := make([]string, len(entries))
	for i, entry := range entries {
		out[i] = entry.Stream + ":" + entry.Log
	}
	return out
}

func TestTheLoggerWritesBothStreamsAsJSONLinesAndSplitsLongLines(t *testing.T) {
	directory := t.TempDir()
	long := strings.Repeat("x", logLineMax+10)
	readied := false
	err := RunLogger(directory, "r-a", strings.NewReader("one\ntwo\n"+long+"\nlast without newline"),
		strings.NewReader("oops\n"), func() error { readied = true; return nil })
	if err != nil || !readied {
		t.Fatalf("err %v, readied %v", err, readied)
	}
	data, _ := os.ReadFile(filepath.Join(directory, "r-a", currentLog))
	got := entries(t, string(data))
	var stdout []string
	for _, entry := range got {
		if entry.Stream == "stdout" {
			stdout = append(stdout, entry.Log)
		}
	}
	want := []string{"one", "two", long[:logLineMax], long[logLineMax:], "last without newline"}
	if fmt.Sprint(stdout) != fmt.Sprint(want) || len(got) != 6 {
		t.Fatalf("stdout %d entries, all %v", len(stdout), logs(got))
	}
	if err := RunLogger(directory, "../etc", strings.NewReader(""), strings.NewReader(""),
		func() error { return nil }); err == nil {
		t.Fatal("a container ID that is not a Replica's was taken")
	}
}

func TestTheLogRotatesAtItsSizeAndKeepsThreeFiles(t *testing.T) {
	dir := t.TempDir()
	writer, err := openLogWriter(dir)
	if err != nil {
		t.Fatal(err)
	}
	line := bytes.Repeat([]byte("y"), 1<<20)
	for range 35 {
		if err := writer.write("stdout", line); err != nil {
			t.Fatal(err)
		}
	}
	_ = writer.close()
	for _, name := range []string{currentLog, currentLog + ".1", currentLog + ".2"} {
		info, err := os.Stat(filepath.Join(dir, name))
		if err != nil || info.Size() > logMaxBytes {
			t.Fatalf("%s: %v %v", name, info, err)
		}
	}
	if _, err := os.Stat(filepath.Join(dir, currentLog+".3")); err == nil {
		t.Fatal("a fourth file was kept")
	}
}

func TestStdoutAndStderrEntriesLieInTheOrderOfTheirTimes(t *testing.T) {
	dir := t.TempDir()
	writer, err := openLogWriter(dir)
	if err != nil {
		t.Fatal(err)
	}
	at := time.Date(2026, 12, 8, 10, 0, 0, 0, time.UTC)
	// A plain counter: the writer reads the clock under its lock, so the race detector finds no race.
	ticks := 0
	writer.now = func() time.Time {
		ticks++
		return at.Add(time.Duration(ticks) * time.Microsecond)
	}
	var wait sync.WaitGroup
	for _, stream := range []string{"stdout", "stderr"} {
		wait.Go(func() {
			for i := range 500 {
				if err := writer.write(stream, fmt.Appendf(nil, "%s %d", stream, i)); err != nil {
					t.Error(err)
				}
			}
		})
	}
	wait.Wait()
	_ = writer.close()
	data, _ := os.ReadFile(filepath.Join(dir, currentLog))
	got := entries(t, string(data))
	if len(got) != 1000 {
		t.Fatalf("%d entries", len(got))
	}
	for i := 1; i < len(got); i++ {
		if got[i].Time.Before(got[i-1].Time) {
			t.Fatalf("entry %d (%v) lies after a later one (%v)", i, got[i].Time, got[i-1].Time)
		}
	}
}

func writeRun(t *testing.T, l Logs, id string, at time.Time, lines ...string) {
	t.Helper()
	writer, err := openLogWriter(l.dir(id))
	if err != nil {
		t.Fatal(err)
	}
	for i, line := range lines {
		writer.now = func() time.Time { return at.Add(time.Duration(i) * time.Second) }
		if err := writer.write("stdout", []byte(line)); err != nil {
			t.Fatal(err)
		}
	}
	_ = writer.close()
}

func read(t *testing.T, l Logs, id string, query LogQuery) []string {
	t.Helper()
	var out bytes.Buffer
	if err := l.Read(context.Background(), id, query, &out, func() {}); err != nil {
		t.Fatal(err)
	}
	return logs(entries(t, out.String()))
}

func TestReadingServesTailSinceAndThePreviousRun(t *testing.T) {
	l := Logs{Directory: t.TempDir()}
	at := time.Date(2026, 12, 4, 10, 0, 0, 0, time.UTC)
	writeRun(t, l, "r-a", at, "first run")
	if err := l.NewRun("r-a"); err != nil {
		t.Fatal(err)
	}
	writeRun(t, l, "r-a", at.Add(time.Minute), "a", "b", "c")
	if got := read(t, l, "r-a", LogQuery{Tail: -1}); fmt.Sprint(got) != "[stdout:a stdout:b stdout:c]" {
		t.Fatalf("all %v", got)
	}
	if got := read(t, l, "r-a", LogQuery{Tail: 2}); fmt.Sprint(got) != "[stdout:b stdout:c]" {
		t.Fatalf("tail %v", got)
	}
	since := at.Add(time.Minute + time.Second)
	if got := read(t, l, "r-a", LogQuery{Tail: -1, Since: &since}); fmt.Sprint(got) != "[stdout:b stdout:c]" {
		t.Fatalf("since %v", got)
	}
	if got := read(t, l, "r-a", LogQuery{Tail: -1, Previous: true}); fmt.Sprint(got) != "[stdout:first run]" {
		t.Fatalf("previous %v", got)
	}
	// Resuming from a time before the restart reads the end of the run before, then this one.
	if got := read(t, l, "r-a", LogQuery{Tail: -1, Since: &at}); fmt.Sprint(got) != "[stdout:first run stdout:a stdout:b stdout:c]" {
		t.Fatalf("since across the restart %v", got)
	}
	if err := l.NewRun("r-a"); err != nil {
		t.Fatal(err)
	}
	if got := read(t, l, "r-a", LogQuery{Tail: -1, Previous: true}); fmt.Sprint(got) != "[stdout:a stdout:b stdout:c]" {
		t.Fatalf("only the last run is kept as previous: %v", got)
	}
	if err := l.Remove("r-a"); err != nil {
		t.Fatal(err)
	}
	if got := read(t, l, "r-a", LogQuery{Tail: -1}); len(got) != 0 {
		t.Fatalf("after removal %v", got)
	}
}

// syncBuffer is a buffer a follower writes to while the test reads it.
type syncBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *syncBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *syncBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

func TestFollowingContinuesAcrossARotationAndARestart(t *testing.T) {
	l := Logs{Directory: t.TempDir()}
	at := time.Date(2026, 12, 4, 10, 0, 0, 0, time.UTC)
	writeRun(t, l, "r-a", at, "before")
	ctx, cancel := context.WithCancel(context.Background())
	out := &syncBuffer{}
	done := make(chan error, 1)
	go func() { done <- l.Read(ctx, "r-a", LogQuery{Tail: 10, Follow: true}, out, func() {}) }()
	eventually(t, "the existing line", func() bool { return strings.Contains(out.String(), "before") })
	writer, _ := openLogWriter(l.dir("r-a"))
	_ = writer.write("stderr", []byte("appended"))
	_ = writer.rotate()
	_ = writer.write("stdout", []byte("after rotation"))
	_ = writer.close()
	eventually(t, "the rotated lines", func() bool { return strings.Contains(out.String(), "after rotation") })
	_ = l.NewRun("r-a")
	writeRun(t, l, "r-a", at, "next run")
	eventually(t, "the next run", func() bool { return strings.Contains(out.String(), "next run") })
	cancel()
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	want := "[stdout:before stderr:appended stdout:after rotation stdout:next run]"
	if got := fmt.Sprint(logs(entries(t, out.String()))); got != want {
		t.Fatalf("followed %s", got)
	}
}

func TestCrashOutputIsTheLogsLast4KiB(t *testing.T) {
	l := Logs{Directory: t.TempDir()}
	var lines []string
	for i := range 400 {
		lines = append(lines, fmt.Sprintf("line %03d of the crash", i))
	}
	writeRun(t, l, "r-a", time.Now(), lines...)
	output := l.Output("r-a", crashOutputBytes)
	if len(output) > crashOutputBytes || !strings.HasSuffix(output, "line 399 of the crash\n") ||
		!strings.HasPrefix(output, "line ") {
		t.Fatalf("%d bytes: %q…", len(output), output[:40])
	}
	if l.Output("r-none", crashOutputBytes) != "" {
		t.Fatal("a container without logs has output")
	}
}

func TestCrashOutputWaitsForTheLoggerToWriteWhatThePipesHeld(t *testing.T) {
	l := Logs{Directory: t.TempDir()}
	stdoutReader, stdoutWriter := io.Pipe()
	stderrReader, stderrWriter := io.Pipe()
	logged := make(chan error, 1)
	go func() {
		logged <- RunLogger(l.Directory, "r-a", stdoutReader, stderrReader, func() error { return nil })
	}()
	if _, err := stdoutWriter.Write([]byte("starting\n")); err != nil {
		t.Fatal(err)
	}
	_ = stdoutWriter.Close()
	// The container exited, but its stderr line is still on the way to the logger.
	output := make(chan string, 1)
	go func() { output <- l.Output("r-a", crashOutputBytes) }()
	if _, err := stderrWriter.Write([]byte("something broke\n")); err != nil {
		t.Fatal(err)
	}
	_ = stderrWriter.Close()
	// stdout and stderr are two pipes, so their lines may land in either order.
	if got := <-output; !strings.Contains(got, "starting\n") || !strings.Contains(got, "something broke\n") {
		t.Fatalf("output %q", got)
	}
	if err := <-logged; err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(l.Directory, "r-a", writingMark)); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("the writing mark outlived the logger: %v", err)
	}
}

func TestTheLogEntryEncodesAsTheFixture(t *testing.T) {
	at, _ := time.Parse(time.RFC3339Nano, "2026-12-04T10:00:01.123456789Z")
	got, _ := v1.Encode(v1.LogEntry{Time: at, Stream: "stdout", Log: "listening on :80"})
	want, _ := os.ReadFile("../../protocol/v1/testdata/log.entry.json")
	var compact bytes.Buffer
	_ = json.Compact(&compact, want)
	if !bytes.Equal(got, compact.Bytes()) {
		t.Fatalf("%s\n%s", got, compact.Bytes())
	}
}
