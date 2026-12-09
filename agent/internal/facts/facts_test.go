package facts

import (
	"context"
	"net/netip"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

func fakeRoot(t *testing.T, files map[string]string) string {
	t.Helper()
	root := t.TempDir()
	for name, content := range files {
		path := filepath.Join(root, name)
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	return root
}

var ubuntu = map[string]string{
	"etc/os-release":                 "PRETTY_NAME=\"Ubuntu 26.04 LTS\"\nID=ubuntu\nVERSION_ID=\"26.04\"\n",
	"proc/sys/kernel/osrelease":      "7.0.0-44-generic\n",
	"proc/sys/kernel/random/boot_id": "6f1c2d3e-4b5a-4c7d-8e9f-0a1b2c3d4e5f\n",
	"proc/meminfo":                   "MemTotal:        8122472 kB\nMemFree:         1000 kB\n",
}

func TestCollectReadsTheHost(t *testing.T) {
	prefix := func(text string) netip.Prefix { return netip.MustParsePrefix(text) }
	host := Host{
		Root:     fakeRoot(t, ubuntu),
		Hostname: func() (string, error) { return "home-vm-2", nil },
		Addresses: func() (map[string][]netip.Prefix, error) {
			return map[string][]netip.Prefix{
				"lo":     {prefix("127.0.0.1/8")},
				"eth0":   {prefix("192.168.1.20/24"), prefix("203.0.113.5/24"), prefix("fe80::1/64"), prefix("fd00::20/64")},
				"cni0":   {prefix("10.42.0.1/24")},
				"wg0":    {prefix("10.100.0.2/24")},
				"enp1s0": {prefix("10.0.0.7/16")},
			}, nil
		},
		ClockSynchronized: func(context.Context) bool { return true },
	}
	facts, err := Collect(context.Background(), host)
	if err != nil {
		t.Fatal(err)
	}
	want := v1.Facts{
		Hostname:    "home-vm-2",
		OS:          v1.OSFacts{ID: "ubuntu", Version: "26.04", Kernel: "7.0.0-44-generic", BootID: "6f1c2d3e-4b5a-4c7d-8e9f-0a1b2c3d4e5f"},
		Arch:        runtime.GOARCH,
		CPUs:        runtime.NumCPU(),
		MemoryBytes: 8122472 * 1024,
		Addresses:   v1.AddressFacts{LAN: []string{"10.0.0.7/16", "192.168.1.20/24", "fd00::20/64"}},
		Clock:       v1.ClockFacts{Synchronized: true},
	}
	got, _ := v1.Encode(facts)
	expected, _ := v1.Encode(want)
	if string(got) != string(expected) {
		t.Fatalf("facts\n got %s\nwant %s", got, expected)
	}
	// What the hello carries decodes strictly: no field is missing or null where protocol 1 refuses it.
	if err := v1.Decode(got, new(v1.Facts)); err != nil {
		t.Fatal(err)
	}
}

// The volume filesystem's facts come from the volume filesystem (package volumes): null before install step 6 made
// it, and as it reports them after.
func TestCollectReportsTheVolumeFilesystem(t *testing.T) {
	host := Host{
		Root:              fakeRoot(t, ubuntu),
		Hostname:          func() (string, error) { return "home-vm-2", nil },
		Addresses:         func() (map[string][]netip.Prefix, error) { return nil, nil },
		ClockSynchronized: func(context.Context) bool { return true },
		VolumeFs:          func(context.Context) *v1.VolumeFsFacts { return nil },
	}
	facts, err := Collect(context.Background(), host)
	if err != nil || facts.VolumeFs != nil {
		t.Fatalf("before step 6: %+v, %v", facts.VolumeFs, err)
	}
	made := &v1.VolumeFsFacts{Kind: "loop", SizeBytes: 47 << 30, FreeBytes: 46 << 30, Reflink: true}
	host.VolumeFs = func(context.Context) *v1.VolumeFsFacts { return made }
	facts, err = Collect(context.Background(), host)
	if err != nil || facts.VolumeFs != made {
		t.Fatalf("after step 6: %+v, %v", facts.VolumeFs, err)
	}
	encoded, _ := v1.Encode(facts)
	if err := v1.Decode(encoded, new(v1.Facts)); err != nil {
		t.Fatal(err)
	}
}

// containerd's facts come from the runtime (package runtime): null before install step 8, then its version and health.
func TestCollectReportsTheRuntime(t *testing.T) {
	host := Host{
		Root:              fakeRoot(t, ubuntu),
		Hostname:          func() (string, error) { return "home-vm-2", nil },
		Addresses:         func() (map[string][]netip.Prefix, error) { return nil, nil },
		ClockSynchronized: func(context.Context) bool { return true },
		Runtime:           func(context.Context) *v1.RuntimeFacts { return nil },
	}
	facts, err := Collect(context.Background(), host)
	if err != nil || facts.Runtime != nil {
		t.Fatalf("before step 8: %+v, %v", facts.Runtime, err)
	}
	installed := &v1.RuntimeFacts{ContainerdVersion: "v2.4.3", Healthy: true}
	host.Runtime = func(context.Context) *v1.RuntimeFacts { return installed }
	facts, err = Collect(context.Background(), host)
	if err != nil || facts.Runtime != installed {
		t.Fatalf("after step 8: %+v, %v", facts.Runtime, err)
	}
	encoded, _ := v1.Encode(facts)
	if !strings.Contains(string(encoded), `"runtime":{"containerdVersion":"v2.4.3","healthy":true}`) {
		t.Fatalf("encoded %s", encoded)
	}
	if err := v1.Decode(encoded, new(v1.Facts)); err != nil {
		t.Fatal(err)
	}
}

func TestCollectNamesWhatItCannotRead(t *testing.T) {
	for missing, reason := range map[string]string{
		"etc/os-release":                 "the operating system",
		"proc/sys/kernel/osrelease":      "osrelease",
		"proc/sys/kernel/random/boot_id": "boot_id",
		"proc/meminfo":                   "meminfo",
	} {
		files := map[string]string{}
		for name, content := range ubuntu {
			if name != missing {
				files[name] = content
			}
		}
		host := Host{Root: fakeRoot(t, files), Hostname: func() (string, error) { return "a", nil },
			Addresses:         func() (map[string][]netip.Prefix, error) { return nil, nil },
			ClockSynchronized: func(context.Context) bool { return false }}
		if _, err := Collect(context.Background(), host); err == nil || !strings.Contains(err.Error(), reason) {
			t.Errorf("without %s: %v", missing, err)
		}
	}
	files := map[string]string{}
	for name, content := range ubuntu {
		files[name] = content
	}
	files["etc/os-release"] = "NAME=Linux\n"
	files["proc/meminfo"] = "MemFree: 1 kB\n"
	host := Host{Root: fakeRoot(t, files), Hostname: func() (string, error) { return "a", nil },
		Addresses:         func() (map[string][]netip.Prefix, error) { return nil, nil },
		ClockSynchronized: func(context.Context) bool { return false }}
	if _, err := Collect(context.Background(), host); err == nil || !strings.Contains(err.Error(), "no ID") {
		t.Fatalf("os-release without an ID: %v", err)
	}
}

func TestTheSystemHostReadsThisMachinesInterfaces(t *testing.T) {
	addresses, err := SystemHost().Addresses()
	if err != nil {
		t.Fatal(err)
	}
	for name := range addresses {
		if name == "" {
			t.Fatal("an interface without a name")
		}
	}
}
