package runtime

import (
	"bufio"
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
	"time"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	"github.com/fastploy/fastploy/agent/internal/statefile"
)

// Each container's log is JSON lines (v1.LogEntry) in its own directory: current.log, rotated at 10 MiB to
// current.log.1 and current.log.2, and the previous run's files as previous.log*. The logger, started by containerd's
// shim for each run, writes them, so a container logs while the Agent restarts.
const (
	logMaxBytes = 10 << 20
	logFiles    = 3
	// logLineMax splits a longer line into several entries.
	logLineMax = 16 << 10
	// crashOutputBytes is how much of the log's end a container's last exit carries.
	crashOutputBytes = 4 << 10
	followEvery      = 250 * time.Millisecond
	currentLog       = "current.log"
	previousLog      = "previous.log"
	// writingMark exists while a run's logger writes current.log: the container's exit can come before the logger
	// read the last lines of its pipes.
	writingMark = "current.writing"
	// loggerDrain bounds how long the output of an exited container waits for the logger to finish, which it does once the
	// container's task is deleted.
	loggerDrain = 2 * time.Second
	// replicaMeta is the file beside a Replica's log that names its Environment, so the log is still served after the
	// Replica left the document; it holds no secret.
	replicaMeta = "replica.json"
)

// Logs is the directory that holds every container's log directory.
type Logs struct {
	Directory string
}

// SystemLogs is the running Server's.
func SystemLogs() Logs {
	return Logs{Directory: "/var/lib/fastploy/logs"}
}

func (l Logs) dir(id string) string { return filepath.Join(l.Directory, id) }

// rotated names a log's files from the oldest: base.2, base.1, base.
func rotated(base string) []string {
	files := make([]string, 0, logFiles)
	for i := logFiles - 1; i > 0; i-- {
		files = append(files, fmt.Sprintf("%s.%d", base, i))
	}
	return append(files, base)
}

// NewRun keeps the run that ended as the previous one, deleting the one before it, before a container starts again.
func (l Logs) NewRun(id string) error {
	dir := l.dir(id)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	for _, file := range rotated(filepath.Join(dir, previousLog)) {
		if err := os.Remove(file); err != nil && !errors.Is(err, fs.ErrNotExist) {
			return err
		}
	}
	current, previous := rotated(filepath.Join(dir, currentLog)), rotated(filepath.Join(dir, previousLog))
	for i := range current {
		if err := os.Rename(current[i], previous[i]); err != nil && !errors.Is(err, fs.ErrNotExist) {
			return err
		}
	}
	return nil
}

type replicaMetaFile struct {
	Environment string `json:"environment"`
}

// Own records the Environment of the Replica whose container writes the log.
func (l Logs) Own(id, environment string) error {
	data, err := json.Marshal(replicaMetaFile{Environment: environment})
	if err != nil {
		return err
	}
	return statefile.Write(filepath.Join(l.dir(id), replicaMeta), data, 0o600)
}

// owner is the Environment Own recorded for a Replica's log.
func (l Logs) owner(id string) (string, bool) {
	data, err := os.ReadFile(filepath.Join(l.dir(id), replicaMeta))
	if err != nil {
		return "", false
	}
	var meta replicaMetaFile
	if json.Unmarshal(data, &meta) != nil || meta.Environment == "" {
		return "", false
	}
	return meta.Environment, true
}

// Remove deletes a container's logs, once housekeeping or a task's retention lets them go.
func (l Logs) Remove(id string) error {
	return os.RemoveAll(l.dir(id))
}

// logWriter appends entries to current.log, rotating it at logMaxBytes.
type logWriter struct {
	mu   sync.Mutex
	dir  string
	file *os.File
	size int64
	now  func() time.Time
}

func openLogWriter(dir string) (*logWriter, error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	w := &logWriter{dir: dir, now: time.Now}
	return w, w.open()
}

func (w *logWriter) open() error {
	file, err := os.OpenFile(filepath.Join(w.dir, currentLog), os.O_WRONLY|os.O_CREATE|os.O_APPEND, 0o600)
	if err != nil {
		return err
	}
	info, err := file.Stat()
	if err != nil {
		_ = file.Close()
		return err
	}
	w.file, w.size = file, info.Size()
	return nil
}

// write appends one entry. Its time is taken under the lock, so stdout's and stderr's entries lie in the file in the
// order of their times, which a reader resuming from a time relies on.
func (w *logWriter) write(stream string, line []byte) error {
	w.mu.Lock()
	defer w.mu.Unlock()
	entry, err := v1.Encode(v1.LogEntry{Time: w.now().UTC(), Stream: stream, Log: string(line)})
	if err != nil {
		return err
	}
	entry = append(entry, '\n')
	if w.size > 0 && w.size+int64(len(entry)) > logMaxBytes {
		if err := w.rotate(); err != nil {
			return err
		}
	}
	n, err := w.file.Write(entry)
	w.size += int64(n)
	return err
}

func (w *logWriter) rotate() error {
	if err := w.file.Close(); err != nil {
		return err
	}
	files := rotated(filepath.Join(w.dir, currentLog))
	for i := 1; i < len(files); i++ {
		if err := os.Rename(files[i], files[i-1]); err != nil && !errors.Is(err, fs.ErrNotExist) {
			return err
		}
	}
	return w.open()
}

func (w *logWriter) close() error {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.file.Close()
}

// copyLines writes each line of r as an entry of stream, splitting lines longer than logLineMax.
func (w *logWriter) copyLines(stream string, r io.Reader) error {
	reader := bufio.NewReaderSize(r, logLineMax)
	for {
		line, err := reader.ReadSlice('\n')
		if len(line) > 0 {
			if writeErr := w.write(stream, bytes.TrimSuffix(line, []byte("\n"))); writeErr != nil {
				return writeErr
			}
		}
		switch {
		case err == nil, errors.Is(err, bufio.ErrBufferFull):
		case errors.Is(err, io.EOF):
			return nil
		default:
			return err
		}
	}
}

// RunLogger is `fastploy-agent logger <directory>`, which containerd's shim starts for every run of a container
// (binary logging): it writes the container's stdout and stderr to its log until both end. ready tells the shim it
// may start the container.
func RunLogger(directory, id string, stdout, stderr io.Reader, ready func() error) error {
	if !replicaID.MatchString(id) {
		return fmt.Errorf("the container ID %q is not a Replica's", id)
	}
	writer, err := openLogWriter(Logs{Directory: directory}.dir(id))
	if err != nil {
		return err
	}
	mark := filepath.Join(writer.dir, writingMark)
	if err := os.WriteFile(mark, nil, 0o600); err != nil {
		_ = writer.close()
		return err
	}
	if err := ready(); err != nil {
		return errors.Join(err, writer.close(), os.Remove(mark))
	}
	errs := make(chan error, 2)
	go func() { errs <- writer.copyLines("stdout", stdout) }()
	go func() { errs <- writer.copyLines("stderr", stderr) }()
	return errors.Join(<-errs, <-errs, writer.close(), os.Remove(mark))
}

// LogQuery is what the logs stream asks: the last Tail entries (all when negative), those since Since (of the previous
// run too), the previous run instead of the current one, and whether to follow the log as it grows.
type LogQuery struct {
	Tail     int
	Since    *time.Time
	Previous bool
	Follow   bool
	// Until, when set, ends a follow once it is closed and the log was read to its end, as a task's does once it ended.
	Until <-chan struct{}
}

// Read writes a container's log entries as JSON lines to w, flushing after each batch, and with Follow keeps writing
// new entries, across rotations and restarts, until ctx ends.
func (l Logs) Read(ctx context.Context, id string, query LogQuery, w io.Writer, flush func()) error {
	base := filepath.Join(l.dir(id), currentLog)
	if query.Previous {
		base = filepath.Join(l.dir(id), previousLog)
		query.Follow = false
	}
	var follower *os.File
	if query.Follow {
		file, err := os.Open(base)
		if err != nil && !errors.Is(err, fs.ErrNotExist) {
			return err
		}
		follower = file
	}
	lines, err := readFiles(rotated(base)[:logFiles-1])
	if err != nil {
		return err
	}
	if query.Since != nil && !query.Previous {
		// A reader resuming from a time also gets what the run before wrote since, so a restart between two reads
		// loses no line.
		previous, err := readFiles(rotated(filepath.Join(l.dir(id), previousLog)))
		if err != nil {
			return err
		}
		lines = append(previous, lines...)
	}
	var rest []byte
	if follower != nil {
		defer func() { _ = follower.Close() }()
		more, partial, err := readNew(follower, nil)
		if err != nil {
			return err
		}
		lines, rest = append(lines, more...), partial
	} else {
		more, err := readFiles([]string{base})
		if err != nil {
			return err
		}
		lines = append(lines, more...)
	}
	if err := writeLines(w, tailOf(sinceOf(lines, query.Since), query.Tail)); err != nil {
		return err
	}
	flush()
	if !query.Follow {
		return nil
	}
	return follow(ctx, base, follower, rest, query, w, flush)
}

// follow writes the entries appended to base from here on. When base is renamed (a rotation, or a new run), the file
// that was read is read to its end and the new one from its start.
func follow(ctx context.Context, base string, file *os.File, partial []byte, query LogQuery, w io.Writer,
	flush func()) error {
	since := query.Since
	ticker := time.NewTicker(followEvery)
	defer ticker.Stop()
	// ending is set once Until closed; the next read that finds nothing new ends the follow.
	ending := false
	for {
		select {
		case <-ctx.Done():
			return nil
		case <-ticker.C:
		}
		var lines [][]byte
		if file != nil {
			more, rest, err := readNew(file, partial)
			if err != nil {
				return err
			}
			lines, partial = more, rest
		}
		if replaced(base, file) {
			next, err := os.Open(base)
			if err == nil {
				if file != nil {
					_ = file.Close()
				}
				file, partial = next, nil
				more, rest, err := readNew(file, nil)
				if err != nil {
					return err
				}
				lines, partial = append(lines, more...), rest
			}
		}
		if len(lines) == 0 {
			if ending {
				return nil
			}
			ending = closed(query.Until)
			continue
		}
		if err := writeLines(w, sinceOf(lines, since)); err != nil {
			return err
		}
		flush()
	}
}

// closed says whether a channel is closed; a nil one never is.
func closed(channel <-chan struct{}) bool {
	if channel == nil {
		return false
	}
	select {
	case <-channel:
		return true
	default:
		return false
	}
}

// replaced says whether base now names another file than the one open, or names one while none is open.
func replaced(base string, file *os.File) bool {
	current, err := os.Stat(base)
	if err != nil {
		return false
	}
	if file == nil {
		return true
	}
	open, err := file.Stat()
	if err != nil {
		return true
	}
	return !os.SameFile(current, open)
}

// readNew reads what was appended to file since the last read, whole lines, and the partial line at its end.
func readNew(file *os.File, partial []byte) ([][]byte, []byte, error) {
	data, err := io.ReadAll(file)
	if err != nil {
		return nil, partial, err
	}
	data = append(partial, data...)
	end := bytes.LastIndexByte(data, '\n')
	if end < 0 {
		return nil, data, nil
	}
	return splitLines(data[:end+1]), bytes.Clone(data[end+1:]), nil
}

func readFiles(files []string) ([][]byte, error) {
	var lines [][]byte
	for _, name := range files {
		data, err := os.ReadFile(name)
		if errors.Is(err, fs.ErrNotExist) {
			continue
		}
		if err != nil {
			return nil, err
		}
		lines = append(lines, splitLines(data)...)
	}
	return lines, nil
}

func splitLines(data []byte) [][]byte {
	var lines [][]byte
	for line := range bytes.SplitSeq(data, []byte("\n")) {
		if len(line) > 0 {
			lines = append(lines, line)
		}
	}
	return lines
}

func tailOf(lines [][]byte, tail int) [][]byte {
	if tail >= 0 && len(lines) > tail {
		return lines[len(lines)-tail:]
	}
	return lines
}

// sinceOf keeps the entries at or after since; an entry that cannot be read is kept.
func sinceOf(lines [][]byte, since *time.Time) [][]byte {
	if since == nil {
		return lines
	}
	kept := lines[:0:0]
	for _, line := range lines {
		var entry struct {
			Time time.Time `json:"time"`
		}
		if json.Unmarshal(line, &entry) != nil || !entry.Time.Before(*since) {
			kept = append(kept, line)
		}
	}
	return kept
}

func writeLines(w io.Writer, lines [][]byte) error {
	for _, line := range lines {
		if _, err := w.Write(append(line, '\n')); err != nil {
			return err
		}
	}
	return nil
}

// Output is the end of an exited container's current log as text, whole lines up to limit bytes, once the run's logger
// wrote what the container's pipes still held (up to loggerDrain).
func (l Logs) Output(id string, limit int) string {
	mark := filepath.Join(l.dir(id), writingMark)
	deadline := time.Now().Add(loggerDrain)
	for time.Now().Before(deadline) {
		if _, err := os.Stat(mark); errors.Is(err, fs.ErrNotExist) {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	return l.Tail(id, limit)
}

// Tail is the end of a container's current log as text, whole lines up to limit bytes.
func (l Logs) Tail(id string, limit int) string {
	lines, err := readFiles(rotated(filepath.Join(l.dir(id), currentLog))[logFiles-2:])
	if err != nil {
		return ""
	}
	var text strings.Builder
	for _, line := range lines[max(0, len(lines)-limit):] {
		var entry v1.LogEntry
		if json.Unmarshal(line, &entry) == nil {
			text.WriteString(entry.Log)
			text.WriteByte('\n')
		}
	}
	output := text.String()
	if len(output) > limit {
		output = output[len(output)-limit:]
		if cut := strings.IndexByte(output, '\n'); cut >= 0 && cut < len(output)-1 {
			output = output[cut+1:]
		}
	}
	return strings.ToValidUTF8(output, "")
}
