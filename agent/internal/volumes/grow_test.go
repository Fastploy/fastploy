package volumes

import (
	"slices"
	"strings"
	"testing"
)

func installedLoop(t *testing.T) (*fakeServer, Volumes) {
	t.Helper()
	server := newLoopServer()
	volumes := server.volumes()
	if _, err := volumes.Install(ctx, Choice{}); err != nil {
		t.Fatal(err)
	}
	server.mutations()
	return server, volumes
}

func size(bytes int64) *int64 { return &bytes }

func filter(commands []string, prefix string) []string {
	out := []string{}
	for _, command := range commands {
		if strings.HasPrefix(command, prefix) {
			out = append(out, command)
		}
	}
	return out
}

// Growth: fallocate the new length, then losetup -c and xfs_growfs, all online.
func TestALoopFileGrowsOnline(t *testing.T) {
	server, volumes := installedLoop(t)
	server.root.FreeBytes += 30 * GiB // the customer grew the root's disk and its filesystem
	server.root.SizeBytes += 30 * GiB
	detail, err := volumes.Grow(ctx, size(70*GiB))
	if err != nil {
		t.Fatal(err)
	}
	ran := server.mutations()
	want := []string{"allocate /var/lib/fastploy/volumes.img 75161927680", "losetup --set-capacity /dev/loop3",
		"xfs_growfs /var/lib/fastploy/volumes"}
	for i, command := range want {
		if !slices.Contains(ran, command) || i > 0 && slices.Index(ran, command) < slices.Index(ran, want[i-1]) {
			t.Fatalf("ran %v, want %v in order", ran, want)
		}
	}
	if detail != "The volume filesystem is 70.0 GiB, was 47.0 GiB." {
		t.Fatalf("detail %q", detail)
	}
	// Growth changes the filesystem only: no file is written and no service restarts.
	if writes := append(filter(ran, "write"), filter(ran, "systemctl")...); len(writes) > 0 {
		t.Fatalf("ran %v", writes)
	}
}

// A second delivery of the same growth finds it done: nothing is allocated, the filesystem is already its size.
func TestGrowingToTheSizeReachedChangesNothing(t *testing.T) {
	server, volumes := installedLoop(t)
	if _, err := volumes.Grow(ctx, size(47*GiB)); err != nil {
		t.Fatal(err)
	}
	for _, command := range server.mutations() {
		if strings.HasPrefix(command, "allocate") || strings.HasPrefix(command, "write") ||
			strings.HasPrefix(command, "systemctl") {
			t.Errorf("ran %q", command)
		}
	}
}

func TestGrowthIsRefusedWithTheReason(t *testing.T) {
	cases := map[string]struct {
		size *int64
		want string
	}{
		"a shrink":           {size(40 * GiB), "the loop file is 47.0 GiB and XFS never shrinks: 40.0 GiB is smaller"},
		"into the reserve":   {size(48 * GiB), "the loop file can grow by 0.0 GiB at most: root 74.5 GiB, 20.1 GiB free, reserve 20.0 GiB; 48.0 GiB is 1.0 GiB more"},
		"not whole GiB":      {size(47*GiB + 4096), "the loop file grows by whole GiB: 50465869824 bytes is not"},
		"a negative size":    {size(-GiB), "the loop file grows by whole GiB"},
		"no size for a loop": {nil, "the volume filesystem is on a loop file, which grows to a size: send sizeBytes"},
	}
	for name, test := range cases {
		t.Run(name, func(t *testing.T) {
			server, volumes := installedLoop(t)
			if _, err := volumes.Grow(ctx, test.size); err == nil || !strings.Contains(err.Error(), test.want) {
				t.Fatalf("error %v, want %q", err, test.want)
			}
			if slices.ContainsFunc(server.mutations(), func(command string) bool {
				return strings.HasPrefix(command, "allocate") || strings.HasPrefix(command, "xfs_growfs")
			}) {
				t.Fatal("grew all the same")
			}
		})
	}
}

func TestANamedDeviceGrowsToItsOwnSize(t *testing.T) {
	server := newDeviceServer()
	volumes := server.volumes()
	if _, err := volumes.Install(ctx, Choice{Device: testDevice}); err != nil {
		t.Fatal(err)
	}
	if _, err := volumes.Grow(ctx, size(300*GiB)); err == nil || !strings.Contains(err.Error(), "grows with the device: send no size") {
		t.Fatalf("error %v", err)
	}
	server.mutations()
	if _, err := volumes.Grow(ctx, nil); err != nil {
		t.Fatal(err)
	}
	if ran := server.mutations(); !slices.Contains(ran, "xfs_growfs /var/lib/fastploy/volumes") {
		t.Fatalf("ran %v", ran)
	}
}

func TestGrowthNeedsTheFilesystemMounted(t *testing.T) {
	if _, err := newLoopServer().volumes().Grow(ctx, size(50*GiB)); err != ErrNotMade {
		t.Fatalf("error %v", err)
	}
	server, volumes := installedLoop(t)
	delete(server.mounts, server.paths.Mount)
	if _, err := volumes.Grow(ctx, size(50*GiB)); err == nil || !strings.Contains(err.Error(), "not mounted") {
		t.Fatalf("error %v", err)
	}
}

func TestTheHelloReportsTheVolumeFilesystem(t *testing.T) {
	server := newLoopServer()
	volumes := server.volumes()
	if facts := volumes.Facts(ctx); facts != nil {
		t.Fatalf("facts before install step 6: %+v", facts)
	}
	if _, err := volumes.Install(ctx, Choice{}); err != nil {
		t.Fatal(err)
	}
	facts := volumes.Facts(ctx)
	if facts == nil || facts.Kind != "loop" || facts.SizeBytes != 47*GiB || facts.FreeBytes != 46*GiB || !facts.Reflink ||
		facts.Error != nil {
		t.Fatalf("facts %+v", facts)
	}
	delete(server.mounts, server.paths.Mount)
	if facts := volumes.Facts(ctx); facts.Error == nil || *facts.Error != "The volume filesystem is not mounted." {
		t.Fatalf("facts %+v", facts)
	}
	// systemd has the failed unit try again, so it is not "failed" for long.
	delete(server.active, UnitName)
	if facts := volumes.Facts(ctx); facts.Error == nil || !strings.HasPrefix(*facts.Error, UnitName+" failed: volume "+
		"filesystem not mounted: /dev/loop3 over /var/lib/fastploy/volumes.img: direct I/O is off") {
		t.Fatalf("facts %+v", facts)
	}
	server = newDeviceServer()
	if _, err := server.volumes().Install(ctx, Choice{Device: testDevice}); err != nil {
		t.Fatal(err)
	}
	if facts := server.volumes().Facts(ctx); facts.Kind != "device" || facts.Error != nil {
		t.Fatalf("facts %+v", facts)
	}
}
