package image

import (
	"slices"
	"testing"
)

// losetup 2.41 prints numbers as JSON numbers; older releases print them as strings.
const losetupOutput = `{
   "loopdevices": [
      {"name": "/dev/loop0", "maj:min": "7:0", "back-ino": 12, "back-maj:min": "252:1"},
      {"name": "/dev/loop3", "maj:min": "7:3", "back-ino": "131", "back-maj:min": "7:0"},
      {"name": "/dev/loop4", "maj:min": "7:4", "back-ino": 133, "back-maj:min": "7:0"},
      {"name": "/dev/loop5", "maj:min": "7:5", "back-ino": null, "back-maj:min": null}
   ]
}`

func TestLoops(t *testing.T) {
	loops, err := parseLoops([]byte(losetupOutput))
	if err != nil {
		t.Fatal(err)
	}
	if len(loops) != 4 {
		t.Fatalf("parsed %d loops", len(loops))
	}
	loop, ok := loopFor(loops, fileIdentity{device: "7:0", inode: 131})
	if !ok || loop.Name != "/dev/loop3" || loop.Device != "7:3" {
		t.Fatalf("loopFor = %+v, %v", loop, ok)
	}
	// The same inode on another filesystem is another file.
	if _, ok := loopFor(loops, fileIdentity{device: "252:1", inode: 131}); ok {
		t.Fatal("matched an inode on the wrong device")
	}
	if empty, err := parseLoops([]byte("\n")); err != nil || empty != nil {
		t.Fatalf("no loop devices = %v, %v", empty, err)
	}
	if _, err := parseLoops([]byte("{")); err == nil {
		t.Fatal("bad JSON must fail")
	}
}

const mountInfo = `22 1 252:1 / / rw,relatime shared:1 - ext4 /dev/vda1 rw
95 22 7:0 / /var/lib/fastploy/volumes rw,noatime shared:50 - xfs /dev/loop0 rw,inode64
301 22 7:3 / /run/fastploy/volumes/abc rw,noatime shared:60 - xfs /dev/loop3 rw,nouuid
302 22 7:3 / /run/fastploy/containerd/c1/rootfs/data rw,noatime shared:60 - xfs /dev/loop3 rw,nouuid
303 22 7:3 / /tmp/with\040space rw shared:60 - xfs /dev/loop3 rw
`

func TestMountInfo(t *testing.T) {
	mounts, err := parseMountInfo([]byte(mountInfo))
	if err != nil {
		t.Fatal(err)
	}
	got := mountsOf(mounts, "7:3")
	want := []string{
		"/run/fastploy/volumes/abc",
		"/run/fastploy/containerd/c1/rootfs/data",
		"/tmp/with space",
	}
	if !slices.Equal(got, want) {
		t.Fatalf("mountsOf = %q", got)
	}
	if _, err := parseMountInfo([]byte("1 2 3\n")); err == nil {
		t.Fatal("a short line must fail")
	}
}

func TestUnescapeMountInfo(t *testing.T) {
	for field, want := range map[string]string{
		`/a\040b`:   "/a b",
		`/a\011b`:   "/a\tb",
		`/a\134b`:   `/a\b`,
		`/plain`:    "/plain",
		`/end\04`:   `/end\04`,
		`/not\9999`: `/not\9999`,
	} {
		if got := unescapeMountInfo(field); got != want {
			t.Errorf("unescapeMountInfo(%q) = %q, want %q", field, got, want)
		}
	}
}
