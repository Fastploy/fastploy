// Command fastploy-init is the entrypoint of every container started from a sealed bundle: it reads the
// container's variables from the tmpfs file the Agent mounts at /.fastploy/env, expands `$(NAME)` in its arguments,
// and executes them in its place, so the App's own program keeps PID 1 and its signals. Built static
// (CGO_ENABLED=0) and shipped in the Server bundle. With initproc.CheckFlag alone it is the runtime check's process
// instead: it drops from root to an unprivileged user, as every database image does, and exits 0.
package main

import (
	"fmt"
	"os"

	"github.com/fastploy/fastploy/agent/internal/initproc"
)

func main() {
	if len(os.Args) == 2 && os.Args[1] == initproc.CheckFlag {
		if err := initproc.DropPrivileges(initproc.CheckUser); err != nil {
			fmt.Fprintln(os.Stderr, "fastploy-init:", err)
			os.Exit(1)
		}
		os.Exit(0)
	}
	err := initproc.Main(os.Args[1:])
	fmt.Fprintln(os.Stderr, "fastploy-init:", err)
	os.Exit(127)
}
