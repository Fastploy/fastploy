package image

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"slices"
	"strings"
	"time"
)

// run runs a host command and returns its standard output; a failure carries its standard error.
func run(ctx context.Context, name string, args ...string) ([]byte, error) {
	var stdout, stderr bytes.Buffer
	command := exec.CommandContext(ctx, name, args...)
	command.Stdout, command.Stderr = &stdout, &stderr
	if err := command.Run(); err != nil {
		return nil, fmt.Errorf("%s %s: %w: %s", name, strings.Join(args, " "), err, strings.TrimSpace(stderr.String()))
	}
	return stdout.Bytes(), nil
}

// loopReleaseLimit bounds the wait for the kernel to let go of a detached loop device, and loopReleasePoll is how often
// it looks.
const (
	loopReleaseLimit = 30 * time.Second
	loopReleasePoll  = 20 * time.Millisecond
)

// detachLoop detaches a loop device and returns once the kernel has let go of it. `losetup --detach` on a device that
// something still holds open (udev's probe after the unmount closed it, typically) only marks it to clear itself on the
// last close and succeeds at once: the device stays attached to the image a moment longer, and a mount of it then finds
// no filesystem. One already gone counts as detached: losetup then says "No such device or address".
func detachLoop(ctx context.Context, loop loopDevice) error {
	if _, err := run(ctx, "losetup", "--detach", loop.Name); err != nil && !LoopGone(err) {
		return err
	}
	return awaitRelease(ctx, listLoops, loop, loopReleaseLimit, loopReleasePoll)
}

// awaitRelease waits until list no longer shows loop attached to its backing file. A device of the same name attached
// to another file is a new attachment, so loop's is gone; one whose backing file the kernel no longer names is still
// being taken apart.
func awaitRelease(ctx context.Context, list func(context.Context) ([]loopDevice, error), loop loopDevice,
	limit, poll time.Duration,
) error {
	deadline := time.Now().Add(limit)
	for {
		loops, err := list(ctx)
		if err != nil {
			return err
		}
		if !slices.ContainsFunc(loops, func(other loopDevice) bool { return sameAttachment(other, loop) }) {
			return nil
		}
		if time.Now().After(deadline) {
			return fmt.Errorf("loop device %s is still attached %s after it was detached: something holds it open",
				loop.Name, limit)
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(poll):
		}
	}
}

func sameAttachment(listed, loop loopDevice) bool {
	if listed.Name != loop.Name {
		return false
	}
	return listed.BackingInode == 0 ||
		(listed.BackingDevice == loop.BackingDevice && listed.BackingInode == loop.BackingInode)
}

// LoopGone is whether losetup failed because the loop device it was given is no longer attached.
func LoopGone(err error) bool {
	return err != nil && strings.Contains(err.Error(), "No such device or address")
}

func listLoops(ctx context.Context) ([]loopDevice, error) {
	output, err := run(ctx, "losetup", "--json", "--list", "--output", "NAME,MAJ:MIN,BACK-INO,BACK-MAJ:MIN")
	if err != nil {
		return nil, err
	}
	return parseLoops(output)
}

func readMounts() ([]mount, error) {
	data, err := os.ReadFile("/proc/self/mountinfo")
	if err != nil {
		return nil, err
	}
	return parseMountInfo(data)
}

// attachment is what the kernel holds of a volume image: its loop device and every mount point of that device.
type attachment struct {
	loop     loopDevice
	attached bool
	mounts   []string
}

func imageAttachment(ctx context.Context, image string) (attachment, error) {
	identity, err := identityOf(image)
	if errors.Is(err, fs.ErrNotExist) {
		return attachment{}, nil
	}
	if err != nil {
		return attachment{}, err
	}
	loops, err := listLoops(ctx)
	if err != nil {
		return attachment{}, err
	}
	loop, attached := loopFor(loops, identity)
	if !attached {
		return attachment{}, nil
	}
	mounts, err := readMounts()
	if err != nil {
		return attachment{}, err
	}
	return attachment{loop: loop, attached: true, mounts: mountsOf(mounts, loop.Device)}, nil
}

func removeIfExists(path string) error {
	if err := os.Remove(path); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	return nil
}

// InHostNamespace runs a program in the mount namespace of the host's init, where containerd and every container see
// what it mounts: the Agent's sandbox (PrivateTmp) gives the Agent a namespace of its own, which receives the host's
// mounts but sends none back.
func InHostNamespace(ctx context.Context, name string, args ...string) ([]byte, error) {
	return run(ctx, "nsenter", append([]string{"--mount=/proc/1/ns/mnt", "--", name}, args...)...)
}
