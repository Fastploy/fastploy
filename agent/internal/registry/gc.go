package registry

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"time"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	fpruntime "github.com/fastploy/fastploy/agent/internal/runtime"
	"github.com/fastploy/fastploy/agent/internal/work"
)

// gcOutputLimit is how much of the collection's output a result keeps: its last lines say what it freed.
const gcOutputLimit = 4096

// limitedBuffer keeps the last limit bytes written to it.
type limitedBuffer struct {
	bytes.Buffer
	limit int
}

func (b *limitedBuffer) Write(p []byte) (int, error) {
	n, err := b.Buffer.Write(p)
	if extra := b.Len() - b.limit; extra > 0 {
		b.Next(extra)
	}
	return n, err
}

// Collect is the registry.gc work: Distribution's garbage-collect with --delete-untagged in the running
// registry container, killed at the payload's limit. Untagged manifests are the build caches a newer build replaced
// and every image the control plane deleted; collection deletes their layers from the bucket. The control plane sends
// it only while no build runs and starts none until its result, since collection would delete what a build pushes
// while it marks. A collection takes minutes on a full registry, so it runs in the background and hands its item
// over: the Server's other work, a proxy's password or a deployment's containers, does not wait for it.
func (r *Registry) Collect(ctx context.Context, item v1.Work, payload any) work.Outcome {
	collect := *payload.(*v1.RegistryGC)
	if collect.TimeoutSeconds <= 0 {
		return work.Failed(errors.New("the collection names no time limit"))
	}
	if run, err := r.Credentials.Registry(); err != nil || run == nil {
		return work.Failed(fmt.Errorf("%w, so it collects nothing", errNotHere))
	}
	if err := r.unavailable(); err != nil {
		return work.Failed(err)
	}
	container, err := r.Containers.Get(ctx, ContainerID)
	if err != nil || container.Task != fpruntime.TaskRunning {
		return work.Failed(errors.New("the Compute's registry is not running yet, so it collects nothing; it is " +
			"collected again within the hour"))
	}
	go func() {
		// The collection outlives the call, not the Agent: ctx is the Agent's work's. One the Agent's stop
		// interrupted is not finished here; the next Agent answers it as interrupted.
		outcome := r.collect(ctx, time.Duration(collect.TimeoutSeconds)*time.Second)
		if ctx.Err() != nil || r.Finish == nil {
			return
		}
		if err := r.Finish(item.ID, outcome); err != nil {
			slog.Error("the registry collection's outcome was not journalled", "work", item.ID, "error", err)
		}
	}()
	return work.Outcome{State: v1.ResultRunning}
}

func (r *Registry) collect(parent context.Context, limit time.Duration) work.Outcome {
	ctx, cancel := context.WithTimeout(parent, limit)
	defer cancel()
	output := &limitedBuffer{limit: gcOutputLimit}
	process, err := r.Containers.Exec(ctx, ContainerID, fpruntime.ExecProcess{
		Command: []string{"registry", "garbage-collect", "--delete-untagged", mountConfig + "/config.yml"},
		Stdout:  output, Stderr: output})
	if err != nil {
		return work.Failed(fmt.Errorf("the collection did not start: %w", err))
	}
	code, err := process.Wait(ctx)
	if errors.Is(err, context.DeadlineExceeded) {
		_ = process.Kill(context.WithoutCancel(ctx))
		return work.Failed(fmt.Errorf("the collection did not finish within %s and was stopped; what it left is "+
			"collected next time", limit))
	}
	if err != nil {
		return work.Failed(err)
	}
	last := strings.TrimSpace(output.String())
	if code != 0 {
		return work.Failed(fmt.Errorf("the collection exited with code %d: %s", code, last))
	}
	return work.Outcome{State: v1.ResultSucceeded, Output: "The registry's unused layers were collected.\n" + last}
}
