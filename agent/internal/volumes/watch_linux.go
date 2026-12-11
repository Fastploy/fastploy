package volumes

import (
	"context"
	"errors"
	"os"
	"time"

	"golang.org/x/sys/unix"
)

// missedMount is the longest a mount goes unseen when the kernel raises no event for it: Linux 7.2 leaves some out that
// reach this namespace from the host's. A look reads one file in /proc.
const missedMount = 5 * time.Second

// WatchMounts waits on /proc/self/mountinfo, which poll(2) reports with POLLPRI when a filesystem was mounted or
// unmounted since it was opened or last polled (proc_pid_mountinfo(5)). The Agent's own mount namespace receives the
// host's mounts. It looks every missedMount as well.
func (systemHost) WatchMounts(ctx context.Context, look func()) error {
	mounts, err := os.Open("/proc/self/mountinfo")
	if err != nil {
		return err
	}
	defer mounts.Close()
	// Closed when ctx ends, which ends the poll.
	ended, end, err := os.Pipe()
	if err != nil {
		return err
	}
	defer ended.Close()
	stop := context.AfterFunc(ctx, func() { end.Close() })
	defer func() {
		if stop() {
			end.Close()
		}
	}()
	// Opened before the first look, so a mount in between is the first change.
	descriptors := []unix.PollFd{{Fd: int32(mounts.Fd()), Events: unix.POLLPRI}, {Fd: int32(ended.Fd())}}
	for ctx.Err() == nil {
		look()
		if _, err := unix.Poll(descriptors, int(missedMount.Milliseconds())); err != nil && !errors.Is(err, unix.EINTR) {
			return err
		}
	}
	return ctx.Err()
}
