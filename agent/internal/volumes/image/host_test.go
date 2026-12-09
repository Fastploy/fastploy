package image

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"
)

func TestLoopGoneIsOnlyALoopDeviceNoLongerAttached(t *testing.T) {
	for message, gone := range map[string]bool{
		"losetup --detach /dev/loop9: exit status 1: losetup: /dev/loop9: detach failed: No such device or address": true,
		"losetup --detach /dev/loop9: exit status 1: losetup: /dev/loop9: detach failed: Device or resource busy":   false,
		"losetup --detach /dev/loop9: exit status 1: losetup: /dev/loop9: Permission denied":                        false,
	} {
		if got := LoopGone(errors.New(message)); got != gone {
			t.Errorf("LoopGone(%q) = %t, want %t", message, got, gone)
		}
	}
	if LoopGone(nil) {
		t.Error("LoopGone(nil) = true")
	}
}

// losetup --detach on a loop device something holds open only marks it to clear itself on the last close: the wait
// ends once the kernel has let go, a device of that name attached to another file meanwhile included.
func TestADetachedLoopIsWaitedForUntilTheKernelLetsGo(t *testing.T) {
	ctx := context.Background()
	loop := loopDevice{Name: "/dev/loop7", Device: "7:7", BackingDevice: "7:3", BackingInode: 131}
	reused := loopDevice{Name: "/dev/loop7", Device: "7:7", BackingDevice: "7:3", BackingInode: 140}
	takingApart := loopDevice{Name: "/dev/loop7", Device: "7:7"}
	for name, answers := range map[string][][]loopDevice{
		"released at once":           {nil},
		"released on the last close": {{loop}, {loop}, {takingApart}, {}},
		"its name reused":            {{loop}, {reused}},
	} {
		calls := 0
		list := func(context.Context) ([]loopDevice, error) {
			answer := answers[min(calls, len(answers)-1)]
			calls++
			return answer, nil
		}
		if err := awaitRelease(ctx, list, loop, time.Minute, time.Millisecond); err != nil || calls != len(answers) {
			t.Errorf("%s: %v after %d listings", name, err, calls)
		}
	}
	held := func(context.Context) ([]loopDevice, error) { return []loopDevice{loop}, nil }
	if err := awaitRelease(ctx, held, loop, 0, time.Millisecond); err == nil ||
		!strings.Contains(err.Error(), "still attached") {
		t.Errorf("a loop device held open: %v", err)
	}
	cancelled, cancel := context.WithCancel(ctx)
	cancel()
	if err := awaitRelease(cancelled, held, loop, time.Minute, time.Millisecond); !errors.Is(err, context.Canceled) {
		t.Errorf("a cancelled wait: %v", err)
	}
	failing := func(context.Context) ([]loopDevice, error) { return nil, errors.New("losetup: exit status 1") }
	if err := awaitRelease(ctx, failing, loop, time.Minute, time.Millisecond); err == nil {
		t.Error("a failed listing counted as released")
	}
}
