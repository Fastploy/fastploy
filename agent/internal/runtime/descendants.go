package runtime

import (
	"context"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
)

const (
	// endedWithin is how long a killed process gets to be gone.
	endedWithin = 500 * time.Millisecond
	endedPoll   = 10 * time.Millisecond
)

// killDescendants kills every process pid started and waits until it saw them end. Killed first, it would leave them to
// the container's first process, and a database clears away no children it did not start: they would stay, dead, until
// the container restarts.
func killDescendants(ctx context.Context, proc string, pid int) {
	ctx, cancel := context.WithTimeout(ctx, endedWithin)
	defer cancel()
	for {
		found := descendants(proc, pid)
		if len(found) == 0 {
			return
		}
		for _, child := range found {
			_ = syscall.Kill(child, syscall.SIGKILL)
		}
		if !sleep(ctx, endedPoll) {
			return
		}
	}
}

func descendants(proc string, pid int) []int {
	// Each thread lists the children it started.
	lists, _ := filepath.Glob(filepath.Join(proc, strconv.Itoa(pid), "task", "*", "children"))
	var found []int
	for _, list := range lists {
		data, err := os.ReadFile(list)
		if err != nil {
			continue
		}
		for _, field := range strings.Fields(string(data)) {
			if child, err := strconv.Atoi(field); err == nil && child > 1 {
				found = append(append(found, child), descendants(proc, child)...)
			}
		}
	}
	return found
}
