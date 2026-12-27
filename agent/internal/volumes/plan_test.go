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
		"40 GB":                   {40 * gb, 32 * gb, false, 10 * GiB, 19 * GiB},
		"80 GB":                   {80 * gb, 72 * gb, false, 10 * GiB, 57 * GiB},
		"500 GB":                  {500 * gb, 492 * gb, false, 50 * gb, 411 * GiB},
		"2 TB":                    {2000 * gb, 1992 * gb, false, 50 * GiB, 1805 * GiB},
		"80 GB, Builds":           {80 * gb, 72 * gb, true, 20 * GiB, 47 * GiB},
		"500 GB, Builds":          {500 * gb, 492 * gb, true, 100 * gb, 365 * GiB},
		"less free than reserved": {40 * gb, 10 * gb, false, 10 * GiB, 0},
	}
	for name, test := range cases {
		t.Run(name, func(t *testing.T) {
			plan := PlanLoop(test.root, test.free, test.builds)
			if plan.ReserveBytes != test.reserve || plan.LoopBytes != test.loop {
				t.Fatalf("plan %+v, want reserve %d and loop %d", plan, test.reserve, test.loop)
			}
		})
	}
	if shortfall := PlanLoop(40*gb, 32*gb, false).Shortfall(); shortfall != 1*GiB {
		t.Fatalf("shortfall %d", shortfall)
	}
	if shortfall := PlanLoop(80*gb, 72*gb, false).Shortfall(); shortfall != 0 {
		t.Fatalf("shortfall %d", shortfall)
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
