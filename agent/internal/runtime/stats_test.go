package runtime

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	"github.com/fastploy/fastploy/agent/internal/volumes"
)

// fixturePaths read testdata/cgroup, testdata/proc and testdata/sys; each container's veth is fpc-<id>.
func fixturePaths(t *testing.T) StatsPaths {
	t.Helper()
	missing := filepath.Join(t.TempDir(), "missing")
	return StatsPaths{Cgroups: "testdata/cgroup", Proc: "testdata/proc", Sys: "testdata/sys", Volumes: t.TempDir(),
		Disk: volumes.Paths{Root: missing, LoopFile: missing, Mount: missing},
		Link: func(id string) string { return "fpc-" + id }}
}

func TestStatsReadTheServerAndEachContainer(t *testing.T) {
	started := time.Date(2026, 12, 4, 9, 0, 0, 0, time.UTC)
	at := time.Date(2026, 12, 4, 10, 5, 0, 0, time.UTC)
	stats := Stats(fixturePaths(t), []StatsContainer{{ID: "r-7f3k2m", StartedAt: &started}, {ID: "r-q4w8zt"},
		{ID: "r-gone"}}, at)

	server := stats.Server
	if !server.BootedAt.Equal(time.Unix(1796104800, 0)) || server.CPUUsageMicros != 6055*10_000 {
		t.Fatalf("CPU: %+v", server)
	}
	if server.MemoryBytes != (4028856-2930392)*1024 {
		t.Fatalf("memory: %+v", server)
	}
	// Only eth0 is backed by a device: lo, wg0 and the veths are not the Server's own traffic.
	if server.NetworkRxBytes != 5000000 || server.NetworkTxBytes != 3000000 {
		t.Fatalf("network: %+v", server)
	}
	if server.DiskUsedBytes != 0 || server.DiskCapacityBytes != 0 {
		t.Fatalf("a disk that is not there: %+v", server)
	}
	if len(stats.Containers) != 2 {
		t.Fatalf("the gone container is left out: %+v", stats.Containers)
	}
	web, plain := stats.Containers[0], stats.Containers[1]
	if web.CPUUsageMicros != 18250000 || web.MemoryBytes != 80000000-6599680 || web.MemoryLimitBytes == nil ||
		*web.MemoryLimitBytes != 536870912 || web.Pids != 5 || !web.StartedAt.Equal(started) {
		t.Fatalf("%+v", web)
	}
	if web.IOReadBytes != 3145728 || web.IOWriteBytes != 4194304 {
		t.Fatalf("io.stat over both devices: %+v", web)
	}
	// The host end sends what the container receives.
	if web.NetworkRxBytes == nil || *web.NetworkRxBytes != 8192 || *web.NetworkTxBytes != 2048 {
		t.Fatalf("veth: %+v", web)
	}
	if plain.MemoryLimitBytes != nil || plain.CPUUsageMicros != 1200 || plain.NetworkRxBytes != nil ||
		plain.StartedAt != nil || plain.IOReadBytes != 0 {
		t.Fatalf("%+v", plain)
	}
}

// The protocol's fixture is what the Agent answers for testdata's files, with the figures statfs reads set.
func TestTheStatsFixtureIsTheAgentsReadingOfTestdata(t *testing.T) {
	started := time.Date(2026, 12, 4, 9, 0, 0, 0, time.UTC)
	stats := Stats(fixturePaths(t), []StatsContainer{{ID: "r-7f3k2m", StartedAt: &started}, {ID: "r-q4w8zt"}},
		time.Date(2026, 12, 4, 10, 5, 0, 0, time.UTC))
	stats.Server.DiskUsedBytes, stats.Server.DiskCapacityBytes = 21474836480, 85899345920
	stats.Containers[0].Volumes = []v1.VolumeStats{{Volume: "vol-6f1e2d3c4b5a", UsedBytes: 734003200,
		CapacityBytes: 10737418240}}
	got, err := v1.Encode(stats)
	if err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile("../../protocol/v1/testdata/runtime.stats.json")
	if err != nil {
		t.Fatal(err)
	}
	var want bytes.Buffer
	if err := json.Compact(&want, data); err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, want.Bytes()) {
		t.Fatalf("runtime.stats.json is not the Agent's reading:\n got: %s\nwant: %s", got, want.Bytes())
	}
}

func TestVolumesAreReadWhereTheyAreStaged(t *testing.T) {
	paths := fixturePaths(t)
	if err := os.Mkdir(filepath.Join(paths.Volumes, "vol-a"), 0o755); err != nil {
		t.Fatal(err)
	}
	stats := Stats(paths, []StatsContainer{{ID: "r-7f3k2m", Volumes: []string{"vol-a", "vol-not-staged"}}}, time.Now())
	read := stats.Containers[0].Volumes
	if len(read) != 1 || read[0].Volume != "vol-a" || read[0].CapacityBytes <= 0 ||
		read[0].UsedBytes > read[0].CapacityBytes {
		t.Fatalf("%+v", read)
	}
}

func TestTheServersDiskCountsTheVolumeFilesystem(t *testing.T) {
	root := space{used: 70 << 30, capacity: 100 << 30}
	volumeFS := space{used: 3 << 30, capacity: 60 << 30}
	loop := int64(60 << 30)
	cases := []struct {
		name           string
		volumeFS       *space
		loopFile       *int64
		used, capacity int64
	}{
		{"without a volume filesystem", nil, nil, 70 << 30, 100 << 30},
		// The loop file is used space on the root from the start; its volumes count by what they hold.
		{"on a loop file", &volumeFS, &loop, 13 << 30, 100 << 30},
		{"on a device of its own", &volumeFS, nil, 73 << 30, 160 << 30},
	}
	for _, c := range cases {
		if used, capacity := diskOf(root, c.volumeFS, c.loopFile); used != c.used || capacity != c.capacity {
			t.Errorf("%s: %d of %d", c.name, used, capacity)
		}
	}
	directory := t.TempDir()
	read, ok := statSpace(directory)
	used, capacity := serverDisk(volumes.Paths{Root: directory, Mount: directory, LoopFile: filepath.Join(directory,
		"none")})
	if !ok || capacity != read.capacity || used <= 0 {
		t.Fatalf("the root alone, its volume mount point not mounted: %d of %d", used, capacity)
	}
}
