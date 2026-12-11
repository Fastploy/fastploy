// SPDX-License-Identifier: Apache-2.0

package physicalpostgres

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/fastploy/fastploy/backup-runner/internal/diskfull"
	"github.com/fastploy/fastploy/backup-runner/internal/run"
)

// recoveryPort is the port of the socket the recovering database listens on, in the restore's own workspace; it
// listens on no network address.
const recoveryPort = 5432

var (
	readyPattern          = regexp.MustCompile(`database system is ready to accept connections`)
	redoDonePattern       = regexp.MustCompile(`redo done at ([0-9A-F]+/[0-9A-F]+)`)
	lastTransactionAt     = regexp.MustCompile(`last completed transaction was at log time ([0-9-]+ [0-9:.]+[+-][0-9:]+)`)
	newTimelinePattern    = regexp.MustCompile(`selected new timeline ID: ([0-9]+)`)
	targetNotReachedError = "recovery ended before configured recovery target was reached"
)

// recovery runs PostgreSQL on a restored data directory until it is recovered: replayed, promoted and stopped
// cleanly. It runs as the database's user, which owns the files, and listens only on a socket of its own, trusting
// local connections, with none of the database's preloaded libraries.
type recovery struct {
	binDir  string
	dataDir string
	workDir string
	spec    run.Spec
	// asOwner is set when the runner runs as root: PostgreSQL refuses root, so it runs as the database's user.
	asOwner bool
}

func newRecovery(binDir, dataDir, workDir string, spec run.Spec) *recovery {
	return &recovery{binDir: binDir, dataDir: dataDir, workDir: workDir, spec: spec, asOwner: os.Geteuid() == 0}
}

// run recovers the database to target, or to the end of its WAL when target is nil. A target after the last
// transaction in the WAL is the end of it too: PostgreSQL stops at that, and the recovery starts again without one.
func (r *recovery) run(ctx context.Context, target *time.Time, inspect Inspect) (RestoreResult, error) {
	socketDir := filepath.Join(r.workDir, "socket")
	hbaFile := filepath.Join(r.workDir, "pg_hba.conf")
	if err := os.MkdirAll(socketDir, 0o700); err != nil {
		return RestoreResult{}, err
	}
	if err := os.WriteFile(hbaFile, []byte("local all all trust\n"), 0o600); err != nil {
		return RestoreResult{}, err
	}
	if err := os.Chmod(r.dataDir, 0o700); err != nil {
		return RestoreResult{}, fmt.Errorf("protect the restored data directory: %w", err)
	}
	if r.asOwner {
		for _, path := range []string{r.workDir, filepath.Dir(r.dataDir)} {
			if err := r.chownTree(path); err != nil {
				return RestoreResult{}, err
			}
		}
	}
	server, err := r.start(ctx, socketDir, hbaFile)
	if err != nil {
		return RestoreResult{}, err
	}
	_, err = server.waitUntilReady(ctx)
	if errors.Is(err, errTargetNotReached) && target != nil {
		if err = rewriteAutoConf(r.dataDir, strings.Join(removeTarget(r.dataDir), "")); err != nil {
			return RestoreResult{}, err
		}
		if server, err = r.start(ctx, socketDir, hbaFile); err != nil {
			return RestoreResult{}, err
		}
		_, err = server.waitUntilReady(ctx)
	}
	if err != nil {
		server.stop()
		return RestoreResult{}, err
	}
	if inspect != nil {
		database := run.Database{Host: socketDir, Port: recoveryPort, Name: r.spec.Database.Name,
			Username: r.spec.Database.Username, Password: r.spec.Database.Password, Version: r.spec.Database.Version}
		if err := inspect(ctx, database); err != nil {
			server.stop()
			return RestoreResult{}, err
		}
	}
	if err := server.stop(); err != nil {
		return RestoreResult{}, err
	}
	if err := rewriteAutoConf(r.dataDir, ""); err != nil {
		return RestoreResult{}, err
	}
	_ = os.Remove(filepath.Join(r.dataDir, "recovery.signal"))
	return server.output.snapshot().result, nil
}

// removeTarget is the recovery settings kept when the recovery target goes: everything but the target.
func removeTarget(dataDir string) []string {
	body, _ := os.ReadFile(filepath.Join(dataDir, "postgresql.auto.conf"))
	kept := make([]string, 0)
	for _, line := range strings.Split(string(body), "\n") {
		if isRecoverySetting(line) && !strings.HasPrefix(strings.TrimSpace(line), "recovery_target_time") {
			kept = append(kept, line+"\n")
		}
	}
	return kept
}

func (r *recovery) chownTree(root string) error {
	uid, gid := r.spec.PhysicalRestore.OwnerUID, r.spec.PhysicalRestore.OwnerGID
	return filepath.WalkDir(root, func(path string, _ fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		return os.Lchown(path, uid, gid)
	})
}

var errTargetNotReached = errors.New(targetNotReachedError)

func (r *recovery) start(ctx context.Context, socketDir, hbaFile string) (*recoveringServer, error) {
	command := exec.CommandContext(ctx, filepath.Join(r.binDir, "postgres"),
		"-D", r.dataDir,
		"-p", fmt.Sprint(recoveryPort),
		"-c", "listen_addresses=",
		"-c", "unix_socket_directories="+socketDir,
		"-c", "hba_file="+hbaFile,
		"-c", "shared_preload_libraries=",
		"-c", "archive_mode=off",
		"-c", "hot_standby=off",
		"-c", "summarize_wal=off",
		"-c", "logging_collector=off",
		"-c", "log_destination=stderr",
		"-c", "lc_messages=C",
		"-c", "timezone=UTC",
		"-c", "log_timezone=UTC",
		"-c", "ssl=off",
		"-c", "jit=off",
	)
	command.Env = []string{"LC_ALL=C.UTF-8", "LANG=C.UTF-8", "PATH=/usr/bin:/bin"}
	command.Cancel = func() error { return command.Process.Signal(syscall.SIGINT) }
	command.WaitDelay = 5 * time.Minute
	if r.asOwner {
		command.SysProcAttr = &syscall.SysProcAttr{Credential: &syscall.Credential{
			Uid: uint32(r.spec.PhysicalRestore.OwnerUID), Gid: uint32(r.spec.PhysicalRestore.OwnerGID),
		}}
	}
	server := &recoveringServer{command: command, done: make(chan struct{})}
	command.Stdout = &server.output
	command.Stderr = &server.output
	if err := command.Start(); err != nil {
		return nil, fmt.Errorf("start PostgreSQL to recover the restored database: %w", err)
	}
	go func() {
		server.exitErr = command.Wait()
		close(server.done)
	}()
	return server, nil
}

// recoveringServer is PostgreSQL recovering the restored database, and what its log said so far.
type recoveringServer struct {
	command *exec.Cmd
	output  recoveryLog
	done    chan struct{}
	exitErr error
}

// waitUntilReady waits until PostgreSQL accepts connections, which it does once it replayed and promoted, or
// answers why it stopped first.
func (s *recoveringServer) waitUntilReady(ctx context.Context) (RestoreResult, error) {
	ticker := time.NewTicker(200 * time.Millisecond)
	defer ticker.Stop()
	for {
		if outcome := s.output.snapshot(); outcome.ready {
			return outcome.result, nil
		}
		select {
		case <-ctx.Done():
			return RestoreResult{}, ctx.Err()
		case <-s.done:
			outcome := s.output.snapshot()
			if outcome.targetNotReached {
				return RestoreResult{}, errTargetNotReached
			}
			failure := fmt.Errorf("PostgreSQL stopped while recovering the restored database (%v): %s", s.exitErr, outcome.tail)
			return RestoreResult{}, diskfull.Explain(failure, outcome.tail)
		case <-ticker.C:
		}
	}
}

// stop shuts PostgreSQL down cleanly, with a checkpoint, so the database starts from it without a recovery.
func (s *recoveringServer) stop() error {
	select {
	case <-s.done:
	default:
		_ = s.command.Process.Signal(syscall.SIGINT)
		select {
		case <-s.done:
		case <-time.After(10 * time.Minute):
			_ = s.command.Process.Kill()
			<-s.done
			return errors.New("PostgreSQL did not stop after recovering the restored database")
		}
	}
	if outcome := s.output.snapshot(); !outcome.shutDown {
		failure := fmt.Errorf("PostgreSQL did not shut down cleanly after recovering the restored database: %s", outcome.tail)
		return diskfull.Explain(failure, outcome.tail)
	}
	return nil
}

// recoveryLog reads PostgreSQL's log as it writes it: whether it is ready, where its replay ended, the timeline it
// chose, its last replayed transaction, and its newest lines, to say why it failed.
type recoveryLog struct {
	mu      sync.Mutex
	pending []byte
	state   recoveryState
}

type recoveryState struct {
	ready            bool
	shutDown         bool
	targetNotReached bool
	result           RestoreResult
	tail             string
}

func (l *recoveryLog) Write(value []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.pending = append(l.pending, value...)
	for {
		index := bytes.IndexByte(l.pending, '\n')
		if index < 0 {
			break
		}
		l.read(string(l.pending[:index]))
		l.pending = l.pending[index+1:]
	}
	return len(value), nil
}

func (l *recoveryLog) read(line string) {
	state := &l.state
	state.tail = tail(state.tail+line+"\n", 4096)
	switch {
	case readyPattern.MatchString(line):
		state.ready = true
	case strings.Contains(line, "database system is shut down"):
		state.shutDown = true
	case strings.Contains(line, targetNotReachedError):
		state.targetNotReached = true
	}
	if match := redoDonePattern.FindStringSubmatch(line); match != nil {
		state.result.RecoveredLSN = match[1]
	}
	if match := newTimelinePattern.FindStringSubmatch(line); match != nil {
		state.result.RecoveredTimeline = match[1]
	}
	if match := lastTransactionAt.FindStringSubmatch(line); match != nil {
		for _, layout := range []string{"2006-01-02 15:04:05.999999-07", "2006-01-02 15:04:05.999999-07:00"} {
			if at, err := time.Parse(layout, match[1]); err == nil {
				state.result.RecoveredAt = at.UTC()
				break
			}
		}
	}
}

func (l *recoveryLog) snapshot() recoveryState {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.state
}

func tail(value string, size int) string {
	if len(value) <= size {
		return value
	}
	return value[len(value)-size:]
}
