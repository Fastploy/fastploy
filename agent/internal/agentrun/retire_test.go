package agentrun

import (
	"context"
	"errors"
	"path/filepath"
	"sync/atomic"
	"testing"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	"github.com/fastploy/fastploy/agent/internal/work"
)

// Once the cleanup starts, every loop that changes the Server has ended before its uninstall runs, and no document
// that arrives during or after it is applied, or the network and proxy documents come back after the erase.
func TestTheCleanupRetiresTheAgentBeforeItsUninstallRuns(t *testing.T) {
	retired := openRetirement(t.Context(), filepath.Join(t.TempDir(), "agent", "retired"))
	var loopEnded atomic.Bool
	retired.start(func(ctx context.Context) {
		<-ctx.Done()
		loopEnded.Store(true)
	})
	var applied atomic.Int32
	executors := map[v1.Kind]work.Executor{
		v1.KindNetConfig: func(context.Context, v1.Work, any) work.Outcome {
			applied.Add(1)
			return work.Outcome{State: v1.ResultSucceeded}
		},
		v1.KindCleanup: func(context.Context, v1.Work, any) work.Outcome {
			if !loopEnded.Load() {
				return work.Failed(errors.New("the uninstall ran while a loop still changed the Server"))
			}
			return work.Outcome{State: v1.ResultSucceeded}
		},
	}
	retired.gate(executors)

	if outcome := executors[v1.KindNetConfig](t.Context(), v1.Work{}, nil); outcome.State != v1.ResultSucceeded {
		t.Fatalf("before the cleanup: %+v", outcome)
	}
	if outcome := executors[v1.KindCleanup](t.Context(), v1.Work{}, nil); outcome.State != v1.ResultSucceeded {
		t.Fatalf("the cleanup: %+v", outcome)
	}
	outcome := executors[v1.KindNetConfig](t.Context(), v1.Work{}, nil)
	if outcome.State != v1.ResultFailed || outcome.Error != errRetired.Error() || applied.Load() != 1 {
		t.Fatalf("after the cleanup: %+v, applied %d times", outcome, applied.Load())
	}
	// FINALIZE, or a second delivery of UNINSTALL, still runs.
	if outcome := executors[v1.KindCleanup](t.Context(), v1.Work{}, nil); outcome.State != v1.ResultSucceeded {
		t.Fatalf("the cleanup again: %+v", outcome)
	}
}

// An Agent that restarts after the cleanup started stays retired: it starts no loop and applies no document.
func TestAnAgentThatStartsRetiredStartsNoLoop(t *testing.T) {
	mark := filepath.Join(t.TempDir(), "agent", "retired")
	if err := openRetirement(t.Context(), mark).retire(); err != nil {
		t.Fatal(err)
	}
	restarted := openRetirement(t.Context(), mark)
	var started atomic.Bool
	restarted.start(func(context.Context) { started.Store(true) })
	executors := map[v1.Kind]work.Executor{v1.KindWorkloadsDesired: func(context.Context, v1.Work, any) work.Outcome {
		started.Store(true)
		return work.Outcome{State: v1.ResultSucceeded}
	}}
	restarted.gate(executors)
	if outcome := executors[v1.KindWorkloadsDesired](t.Context(), v1.Work{}, nil); outcome.State != v1.ResultFailed {
		t.Fatalf("%+v", outcome)
	}
	fenced := false
	if err := restarted.unless(func(context.Context) error { fenced = true; return nil })(t.Context()); err != nil || fenced {
		t.Fatal("a retired Agent fenced its firewall")
	}
	restarted.loops.Wait()
	if started.Load() {
		t.Fatal("a retired Agent started a loop or applied a document")
	}
}
