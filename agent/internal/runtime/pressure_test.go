package runtime

import (
	"testing"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	"github.com/fastploy/fastploy/agent/internal/volumes"
)

func TestMemAvailable(t *testing.T) {
	meminfo := "MemTotal:        2000000 kB\nMemFree:          50000 kB\nMemAvailable:      90000 kB\n"
	if got, ok := meminfoBytes(meminfo, "MemAvailable:"); !ok || got != 90000*1024 {
		t.Fatalf("meminfoBytes = %d, %v", got, ok)
	}
	if _, ok := meminfoBytes("MemTotal: 1 kB\n", "MemAvailable:"); ok {
		t.Fatal("meminfoBytes without the line answered a value")
	}
	if _, ok := meminfoBytes("MemAvailable: lots kB\n", "MemAvailable:"); ok {
		t.Fatal("meminfoBytes of a malformed line answered a value")
	}
}

func TestDiskShort(t *testing.T) {
	cases := []struct {
		available, total uint64
		want             bool
	}{{9, 100, true}, {10, 100, false}, {50, 100, false}, {0, 0, false}}
	for _, c := range cases {
		if got := diskShort(c.available, c.total); got != c.want {
			t.Errorf("diskShort(%d, %d) = %v, want %v", c.available, c.total, got, c.want)
		}
	}
}

// A 96 GiB root in loop mode keeps a 24 GiB reserve; image collection starts under a quarter of it, 6 GiB free. The
// loop file makes such a root read 90% full while 9.5 GiB are free, which is no pressure.
func TestRootShort(t *testing.T) {
	const gib = int64(1) << 30
	reserve := volumes.Reserve(96*gib, false)
	cases := []struct {
		free int64
		want bool
	}{{gib * 19 / 2, false}, {6 * gib, false}, {6*gib - 1, true}, {0, true}}
	for _, c := range cases {
		if got := rootShort(c.free, reserve); got != c.want {
			t.Errorf("rootShort(%d, %d) = %v, want %v", c.free, reserve, got, c.want)
		}
	}
}

func TestVolumesShortWithoutAVolumeFilesystem(t *testing.T) {
	dir := t.TempDir()
	if volumesShort(volumes.Paths{Root: dir, Mount: dir}) {
		t.Fatal("a volume directory on the root's own filesystem reported pressure")
	}
	if volumesShort(volumes.Paths{Root: dir, Mount: dir + "/missing"}) {
		t.Fatal("a missing volume filesystem reported pressure")
	}
}

func TestPidsShort(t *testing.T) {
	cases := []struct {
		loadavg, pidMax string
		want            bool
	}{
		{"0.10 0.20 0.30 2/950 12345\n", "1000\n", true},
		{"0.10 0.20 0.30 2/900 12345\n", "1000\n", false},
		{"0.10 0.20 0.30 2/150 12345\n", "4194304\n", false},
		{"0.10 0.20", "1000", false},
		{"0.10 0.20 0.30 950 1", "1000", false},
		{"0.10 0.20 0.30 2/x 1", "1000", false},
		{"0.10 0.20 0.30 2/950 1", "none", false},
		{"0.10 0.20 0.30 2/950 1", "0", false},
	}
	for _, c := range cases {
		if got := pidsShort(c.loadavg, c.pidMax); got != c.want {
			t.Errorf("pidsShort(%q, %q) = %v, want %v", c.loadavg, c.pidMax, got, c.want)
		}
	}
}

func TestReadPressureNeverFails(t *testing.T) {
	_ = ReadPressure()
}

func TestReporterSendsPressure(t *testing.T) {
	reporter := &Reporter{Pressure: func() v1.RuntimePressure { return v1.RuntimePressure{Disk: true} }}
	report := reporter.report("heartbeat", "e", 1, "d", v1.RuntimeContainers{Healthy: true})
	if !report.Pressure.Disk || report.Pressure.Memory || report.Pressure.PIDs {
		t.Fatalf("pressure = %+v", report.Pressure)
	}
}
