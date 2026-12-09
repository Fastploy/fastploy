package runtime

import (
	"context"
	"fmt"
)

// withVariables is the runtime as exec'd processes see it: every process exec'd in a container (the terminal, command
// checks, tasks' commands) receives the container's variables from its tmpfs in its process spec, which containerd
// keeps in the shim's state under /run and in memory, never in its metadata on disk.
type withVariables struct {
	Runtime
	secrets Secrets
}

func (w withVariables) Exec(ctx context.Context, id string, process ExecProcess) (Process, error) {
	variables, err := w.secrets.Env(id)
	if err != nil {
		return nil, fmt.Errorf("the container's variables: %w", err)
	}
	process.Env = append(append(process.Env[:0:0], variables...), process.Env...)
	return w.Runtime.Exec(ctx, id, process)
}
