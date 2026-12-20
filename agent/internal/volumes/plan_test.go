package volumes

import (
	"testing"

	"github.com/fastploy/fastploy/agent/internal/hostsecurity"
)

// A 40 GB root is refused, 80 GB and 500 GB roots are not, and the Builds role keeps a larger reserve.
func TestPlanLoop(t *testing.T) {
	const gb = int64(1e9)
	cases := map[string]struct {
		root, free int64
		builds     bool
		reserve    int64
		loop       int64
	}{
		"40 GB":                   {40 * gb, 32 * gb, false, 20 * GiB, 9 * GiB},
		"80 GB":                   {80 * gb, 72 * gb, false, 20 * GiB, 47 * GiB},
		"500 GB":                  {500 * gb, 492 * gb, false, 125 * gb, 341 * GiB},
		"80 GB, Builds":           {80 * gb, 72 * gb, true, 40 * GiB, 27 * GiB},
		"500 GB, Builds":          {500 * gb, 492 * gb, true, 200 * gb, 271 * GiB},
		"less free than reserved": {40 * gb, 10 * gb, false, 20 * GiB, 0},
	}
	for name, test := range cases {
		t.Run(name, func(t *testing.T) {
			plan := PlanLoop(test.root, test.free, test.builds)
			if plan.ReserveBytes != test.reserve || plan.LoopBytes != test.loop {
				t.Fatalf("plan %+v, want reserve %d and loop %d", plan, test.reserve, test.loop)
			}
		})
	}
	if shortfall := PlanLoop(40*gb, 32*gb, false).Shortfall(); shortfall != 11*GiB {
		t.Fatalf("shortfall %d", shortfall)
	}
	if shortfall := PlanLoop(80*gb, 72*gb, false).Shortfall(); shortfall != 0 {
		t.Fatalf("shortfall %d", shortfall)
	}
}

// The loop file leaves the reserve free on the root, and no more than a GiB beside it, for containerd's image store,
// container logs and the system: the preallocated file counts as used, so what images may use is the reserve,
// which grows with the root and with the Builds role.
func TestTheLoopFileLeavesTheReserveForTheImageStore(t *testing.T) {
	const gb = int64(1e9)
	for _, root := range []int64{48 * gb, 80 * gb, 200 * gb, 500 * gb, 2000 * gb} {
		for _, builds := range []bool{false, true} {
			free := root - 8*gb // a fresh Ubuntu 26.04 install
			plan := PlanLoop(root, free, builds)
			left := plan.FreeBytes - plan.LoopBytes
			if plan.LoopBytes > 0 && (left < plan.ReserveBytes || left >= plan.ReserveBytes+GiB) {
				t.Errorf("root %d GB, Builds %t: %s left on the root, reserve %s", root/gb, builds, Gibs(left),
					Gibs(plan.ReserveBytes))
			}
			if minimum := map[bool]int64{false: 20 * GiB, true: 40 * GiB}[builds]; plan.ReserveBytes < minimum ||
				plan.ReserveBytes < root/4 {
				t.Errorf("root %d GB, Builds %t: reserve %s", root/gb, builds, Gibs(plan.ReserveBytes))
			}
		}
	}
}

func TestADeviceIsNamedDirectlyInDiskByID(t *testing.T) {
	for _, device := range []string{"/dev/disk/by-id/nvme-Samsung_SSD_980_1TB-S64", "/dev/disk/by-id/ata-QEMU_HARDDISK_QM00001"} {
		if err := CheckDevicePath(device); err != nil {
			t.Errorf("%s: %v", device, err)
		}
	}
	for _, device := range []string{"/dev/sdb", "/dev/disk/by-id/", "/dev/disk/by-id", "/dev/disk/by-id/../../sda",
		"/dev/disk/by-id/a/../../../sda", "/dev/disk/by-id/./x", "/dev/disk/by-id//x", "/dev/disk/by-id/x/",
		"/dev/disk/by-id/wwn-0x5/part1", "/dev/disk/by-id/..", "dev/disk/by-id/x"} {
		if err := CheckDevicePath(device); err == nil {
			t.Errorf("%s passed", device)
		}
	}
}

// The security report leaves the loop file out of the system disk by this path; hostsecurity cannot import volumes.
func TestSecurityReportNamesTheLoopFile(t *testing.T) {
	if hostsecurity.VolumeLoopFile != SystemPaths().LoopFile {
		t.Fatalf("hostsecurity.VolumeLoopFile = %q, want %q", hostsecurity.VolumeLoopFile, SystemPaths().LoopFile)
	}
}
