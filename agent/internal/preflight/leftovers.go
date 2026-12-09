package preflight

import (
	"context"
	"path/filepath"
	"slices"
	"strconv"
	"strings"

	"github.com/fastploy/fastploy/agent/internal/volumes/image"
)

// detachLoop detaches a measurement's loop device; one the kernel already released (a loop device set up to clear
// itself goes once its last user lets go) counts as detached.
func detachLoop(ctx context.Context, run func(context.Context, string, ...string) ([]byte, error), device string) error {
	if _, err := run(ctx, "losetup", "-d", device); err != nil && !image.LoopGone(err) {
		return err
	}
	return nil
}

// leftoverPrefix starts the name of every directory the fsync measurements make beside the Server's data, followed
// by "volume-" for the volume measurement and the measuring process's ID, so a later preflight knows a dead one's.
const leftoverPrefix = ".fastploy-preflight-"

// measurementLeftovers is what a killed preflight left and how to take it apart: the mounts, deepest first, then the loop
// devices, the inner layer's first, then the directories.
type measurementLeftovers struct {
	unmount []string
	detach  []string
	remove  []string
}

// planLeftovers plans the removal of the measurement directories whose process is gone, among the mount points and
// the loop devices (by their backing files) the system has.
func planLeftovers(directories, mounts []string, loops map[string]string, alive func(pid int) bool) measurementLeftovers {
	plan := measurementLeftovers{}
	under := func(path string) bool {
		return slices.ContainsFunc(plan.remove, func(directory string) bool {
			return strings.HasPrefix(path, directory+string(filepath.Separator))
		})
	}
	for _, directory := range directories {
		if pid, ok := leftoverPID(filepath.Base(directory)); !ok || !alive(pid) {
			plan.remove = append(plan.remove, directory)
		}
	}
	deepestFirst := func(a, b string) int { return len(b) - len(a) }
	for _, mount := range mounts {
		if under(mount) {
			plan.unmount = append(plan.unmount, mount)
		}
	}
	slices.SortStableFunc(plan.unmount, deepestFirst)
	files := []string{}
	for _, file := range loops {
		if under(file) {
			files = append(files, file)
		}
	}
	slices.SortStableFunc(files, deepestFirst)
	for _, file := range files {
		for device, backing := range loops {
			if backing == file {
				plan.detach = append(plan.detach, device)
			}
		}
	}
	return plan
}

func leftoverPID(name string) (int, bool) {
	rest := strings.TrimPrefix(strings.TrimPrefix(name, leftoverPrefix), "volume-")
	digits, _, _ := strings.Cut(rest, "-")
	pid, err := strconv.Atoi(digits)
	return pid, err == nil && pid > 0
}
