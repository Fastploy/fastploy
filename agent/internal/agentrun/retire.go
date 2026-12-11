package agentrun

import (
	"context"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	"github.com/fastploy/fastploy/agent/internal/statefile"
	"github.com/fastploy/fastploy/agent/internal/work"
)

// errRetired answers every work item but the cleanup's once the Server is being removed.
var errRetired = errors.New("this Server is being removed: its Agent applies no more work")

// retirement stops the Agent changing its Server once the Server's cleanup starts, before the cleanup's uninstall
// removes anything: from then on the Agent applies no document and runs none of the loops that write the Server's
// state (containers, the network's tables, the proxy's document, the registry), so nothing the uninstall removes comes
// back. Its mark is a file in the Agent's own directory, which the uninstall keeps for FINALIZE: an Agent that starts
// retired starts none of those loops.
type retirement struct {
	mark    string
	retired atomic.Bool
	ctx     context.Context
	cancel  context.CancelFunc
	loops   sync.WaitGroup
	once    sync.Once
	err     error
}

// openRetirement reads the mark at path; the loops it starts end with ctx or when the Server retires.
func openRetirement(ctx context.Context, path string) *retirement {
	r := &retirement{mark: path}
	r.ctx, r.cancel = context.WithCancel(ctx)
	if _, err := os.Stat(path); err == nil {
		r.retired.Store(true)
		r.cancel()
	}
	return r
}

// start runs loop until the Server retires, unless it already has.
func (r *retirement) start(loop func(ctx context.Context)) {
	if r.retired.Load() {
		return
	}
	r.loops.Add(1)
	go func() {
		defer r.loops.Done()
		loop(r.ctx)
	}()
}

// gate refuses every executor's work once the Server retired, and retires it before the cleanup's runs.
func (r *retirement) gate(executors map[v1.Kind]work.Executor) {
	for kind, executor := range executors {
		if kind == v1.KindCleanup {
			executors[kind] = func(ctx context.Context, item v1.Work, payload any) work.Outcome {
				if err := r.retire(); err != nil {
					return work.Failed(err)
				}
				return executor(ctx, item, payload)
			}
			continue
		}
		executors[kind] = func(ctx context.Context, item v1.Work, payload any) work.Outcome {
			if r.retired.Load() {
				return work.Failed(errRetired)
			}
			return executor(ctx, item, payload)
		}
	}
}

// retire writes the mark, so a restart stays retired, then ends every loop and waits for them.
func (r *retirement) retire() error {
	r.once.Do(func() {
		r.retired.Store(true)
		if err := os.MkdirAll(filepath.Dir(r.mark), 0o700); err == nil || errors.Is(err, fs.ErrExist) {
			r.err = statefile.Write(r.mark, nil, 0o600)
		} else {
			r.err = err
		}
		r.cancel()
		r.loops.Wait()
	})
	return r.err
}

// unless is fence until the Server retired, and nothing after: a retired Server's firewall is being removed.
func (r *retirement) unless(fence func(context.Context) error) func(context.Context) error {
	return func(ctx context.Context) error {
		if r.retired.Load() {
			return nil
		}
		return fence(ctx)
	}
}
