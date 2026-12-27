package volumes

import (
	"context"
	"errors"
	"slices"
	"strings"
	"testing"
	"time"
)

// keeping is a Server with a loop file of 80 GiB on a 107 GiB disk, and its keeper.
func keeping(t *testing.T) (*fakeServer, *Keeper) {
	t.Helper()
	server, volumes := installedLoop(t)
	keeper := &Keeper{Volumes: volumes, Now: func() time.Time { return time.Unix(0, 0).Add(settleEvery * 2) },
		Grow: server.Run}
	return server, keeper
}

func installedLoop(t *testing.T) (*fakeServer, Volumes) {
	t.Helper()
	server := newLoopServer()
	server.root = Space{SizeBytes: 100 * GiB, FreeBytes: 90 * GiB}
	volumes := server.volumes()
	if _, err := volumes.Install(ctx, Choice{}); err != nil {
		t.Fatal(err)
	}
	server.mutations()
	return server, volumes
}

func passes(t *testing.T, keeper *Keeper, count int) {
	t.Helper()
	for range count {
		if err := keeper.Pass(ctx); err != nil {
			t.Fatal(err)
		}
	}
}

func TestTheLoopFileTakesWhatVolumesUseAndALittleRoom(t *testing.T) {
	server, keeper := keeping(t)
	passes(t, keeper, 40)

	loop := testPaths().LoopFile
	if taken := server.allocated[loop]; taken > 8*GiB {
		t.Fatalf("an empty volume filesystem takes %s", Gibs(taken))
	}
	room, err := keeper.Volumes.Space()
	if err != nil {
		t.Fatal(err)
	}
	// Everything but the reserve, the system's 10 GiB and what XFS keeps for itself.
	if room.FreeBytes != 79*GiB || room.SizeBytes != 80*GiB {
		t.Fatalf("Volumes may fill %s of %s", Gibs(room.FreeBytes), Gibs(room.SizeBytes))
	}

	server.used = 30 * GiB
	passes(t, keeper, 40)
	taken := server.allocated[loop]
	if taken < 31*GiB+2*GiB || taken > 31*GiB+3*3*GiB {
		t.Fatalf("Volumes that hold 30 GiB take %s", Gibs(taken))
	}
	if server.sizes[loop] != taken+server.sizes[testPaths().Mount+"/"+heldName] {
		t.Fatal("a block that is not held is not on the root's disk")
	}

	server.used = 0
	passes(t, keeper, 40)
	if taken := server.allocated[loop]; taken > 9*GiB {
		t.Fatalf("after its Volumes were deleted the loop file still takes %s", Gibs(taken))
	}
}

func TestTheNextPassDecides(t *testing.T) {
	base := disk{size: 100 * GiB, allocated: 40 * GiB, held: 60 * GiB, free: 7 * GiB, rootFree: 50 * GiB,
		reserve: 10 * GiB}
	low := base.low()
	for name, test := range map[string]struct {
		change func(*disk)
		held   int64
	}{
		"enough room": {func(*disk) {}, 60 * GiB},
		"low room":    {func(d *disk) { d.free = low - GiB }, 60*GiB - low - GiB},
		"room that falls fast": {func(d *disk) { d.free, d.fell = 7*GiB, 3*GiB },
			60*GiB - (2*low + 12*GiB - 7*GiB)},
		"much room":                        {func(d *disk) { d.free = 40 * GiB }, 64 * GiB},
		"half of the reserve may be taken": {func(d *disk) { d.free, d.rootFree = GiB, 6*GiB }, 59 * GiB},
		"never more":                       {func(d *disk) { d.free, d.rootFree = GiB, 5*GiB }, 60 * GiB},
		"nothing held":                     {func(d *disk) { d.free, d.held = GiB, 0 }, 0},
	} {
		t.Run(name, func(t *testing.T) {
			state := base
			test.change(&state)
			if held := state.nextHeld(); held-test.held > smallestChange || test.held-held > smallestChange {
				t.Fatalf("held %s, want %s", Gibs(held), Gibs(test.held))
			}
		})
	}
}

func TestTheLoopFileGrowsWithItsDisk(t *testing.T) {
	server, keeper := keeping(t)
	passes(t, keeper, 40)
	before, _ := keeper.Volumes.Space()
	server.root.SizeBytes += 100 * GiB
	server.root.FreeBytes += 100 * GiB
	passes(t, keeper, 80)

	room, err := keeper.Volumes.Space()
	if err != nil {
		t.Fatal(err)
	}
	// The reserve grows with the disk, and the loop file by whole steps.
	if gained := room.SizeBytes - before.SizeBytes; gained < 90*GiB-growStep || gained > 90*GiB {
		t.Fatalf("100 GiB more disk gave Volumes %s", Gibs(gained))
	}
	if taken := server.allocated[testPaths().LoopFile]; taken > 21*GiB {
		t.Fatalf("a larger disk's loop file takes %s", Gibs(taken))
	}
}

func TestADeviceIsOnlyGrownIntoItsNewSize(t *testing.T) {
	server := newDeviceServer()
	volumes := server.volumes()
	if _, err := volumes.Install(ctx, Choice{Device: testDevice}); err != nil {
		t.Fatal(err)
	}
	server.mutations()
	keeper := &Keeper{Volumes: volumes, Grow: server.Run,
		Now: func() time.Time { return time.Unix(0, 0).Add(settleEvery) }}
	passes(t, keeper, 3)
	if ran := server.mutations(); !slices.Equal(ran, []string{"xfs_growfs -d " + testPaths().Mount}) {
		t.Fatalf("ran %q", ran)
	}
}

func TestNothingIsKeptBeforeTheFilesystemIsMounted(t *testing.T) {
	server, keeper := keeping(t)
	delete(server.mounts, testPaths().Mount)
	passes(t, keeper, 1)
	if held := server.sizes[testPaths().Mount+"/"+heldName]; held != 0 {
		t.Fatalf("held %s under an empty mount point", Gibs(held))
	}
	empty := newLoopServer()
	if err := (&Keeper{Volumes: empty.volumes(), Now: time.Now}).Pass(ctx); err != nil {
		t.Fatalf("before the install: %v", err)
	}
}

// A stopped Agent takes no more room, so it leaves some, and takes it back when it runs again.
func TestAStoppedAgentLeavesRoom(t *testing.T) {
	server, keeper := keeping(t)
	passes(t, keeper, 40)
	running := server.allocated[testPaths().LoopFile]
	stopped, cancel := context.WithCancel(ctx)
	cancel()
	keeper.Run(stopped)
	if left := server.allocated[testPaths().LoopFile] - running; left != leftOnStop {
		t.Fatalf("a stopped Agent left %s", Gibs(left))
	}
	passes(t, keeper, 40)
	if server.allocated[testPaths().LoopFile] > running+GiB {
		t.Fatal("the running Agent did not take it back")
	}
}

// A root too full to have every block allocated is told in the facts, and the passes go on.
func TestHolesTheRootCannotFillAreAWarning(t *testing.T) {
	server, keeper := keeping(t)
	server.allocated[testPaths().LoopFile] -= 5 * GiB
	server.root.FreeBytes = GiB
	if err := keeper.Pass(ctx); err == nil {
		t.Fatal("settling a loop file the root has no room for worked")
	}
	server.active[UnitName] = true
	facts := keeper.Volumes.Facts(ctx)
	if facts == nil || facts.Error == nil || !strings.Contains(*facts.Error, "5.0 GiB of its room is not on the root's disk") {
		t.Fatalf("facts %+v", facts)
	}
	passes(t, keeper, 1)
}

func TestAFailureIsLoggedOnce(t *testing.T) {
	keeper := &Keeper{}
	keeper.report(errors.New("no room"))
	if keeper.failure != "no room" {
		t.Fatalf("failure %q", keeper.failure)
	}
	keeper.report(nil)
	if keeper.failure != "" {
		t.Fatalf("a pass that worked left %q", keeper.failure)
	}
}
