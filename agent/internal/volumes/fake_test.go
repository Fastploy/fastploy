package volumes

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
)

// fakeServer is a Server as the volume filesystem sees it: config files, the loop file's size and allocation, loop
// devices, block devices with their signatures, the mount table and systemd's units.
type fakeServer struct {
	mutex sync.Mutex
	paths Paths
	files map[string]string
	// sizes and allocated are the regular files the volume filesystem sizes: the loop file.
	sizes     map[string]int64
	allocated map[string]int64
	root      Space
	loops     map[string]*fakeLoop
	// signatures are each block device's, by its path or, for a loop device, its backing file.
	signatures map[string][]Signature
	numbers    map[string]string
	mounts     map[string]string
	// mountSize is the size of the filesystem mounted at the mount point.
	mountSize int64
	// used is what Volumes hold of it.
	used    int64
	enabled map[string]bool
	active  map[string]bool
	ran     []string
	// noDirectIO is a root that cannot serve direct I/O: losetup attaches without it and does not say so.
	noDirectIO bool
	busy       bool
	// directories are those that exist: a file is made only in one of them.
	directories map[string]bool
	// immutable are the directories with the immutable attribute, which nothing may write in.
	immutable map[string]bool
	// failing commands fail, by their first words.
	failing []string
	// releasedLoops has the kernel release each loop device just before losetup detaches it.
	releasedLoops bool
	// linkAfter, when set, is how many looks at a missing device pass before udev links it as linkNumber.
	linkAfter  int
	linkNumber string
	// mountChanges are the changes of the mount table WatchMounts tells of.
	mountChanges chan struct{}
}

func (h *fakeServer) WatchMounts(ctx context.Context, look func()) error {
	for {
		look()
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-h.mountChanges:
		}
	}
}

type fakeLoop struct {
	file string
	// backing is the device number of the filesystem that holds file, for a volume's image.
	backing string
	number  string
	dio     bool
	size    int64
	discard bool
}

func newFakeServer(paths Paths) *fakeServer {
	return &fakeServer{paths: paths, files: map[string]string{}, sizes: map[string]int64{},
		allocated: map[string]int64{}, root: Space{SizeBytes: 80e9, FreeBytes: 72e9}, loops: map[string]*fakeLoop{},
		signatures: map[string][]Signature{}, numbers: map[string]string{}, mounts: map[string]string{},
		enabled: map[string]bool{}, active: map[string]bool{}, directories: map[string]bool{"/var/lib": true},
		immutable: map[string]bool{}}
}

func testPaths() Paths {
	return Paths{Root: "/var/lib", LoopFile: "/var/lib/fastploy/volumes.img", Mount: "/var/lib/fastploy/volumes",
		State: "/etc/fastploy/volumes.json", Units: "/etc/systemd/system", Binary: "/usr/local/bin/fastploy-agent",
		Choices: "/var/lib/fastploy/agent/install.json"}
}

func (h *fakeServer) volumes() Volumes { return Volumes{Host: h, Paths: h.paths} }

type fakeInfo struct {
	fs.FileInfo
	size int64
}

func (i fakeInfo) Size() int64 { return i.size }

func (h *fakeServer) ReadFile(path string) ([]byte, error) {
	h.mutex.Lock()
	defer h.mutex.Unlock()
	if path == "/proc/self/mountinfo" {
		lines := []string{"22 1 8:1 / / rw,relatime - ext4 /dev/sda1 rw"}
		for mount, number := range h.mounts {
			lines = append(lines, fmt.Sprintf("41 22 %s / %s rw,noatime - xfs /dev/x rw", number, mount))
		}
		return []byte(strings.Join(lines, "\n") + "\n"), nil
	}
	for name, loop := range h.loops {
		switch path {
		case "/sys/block/" + strings.TrimPrefix(name, "/dev/") + "/loop/dio":
			if loop.dio {
				return []byte("1\n"), nil
			}
			return []byte("0\n"), nil
		case "/sys/block/" + strings.TrimPrefix(name, "/dev/") + "/queue/logical_block_size":
			return []byte("4096\n"), nil
		}
	}
	content, ok := h.files[path]
	if !ok {
		return nil, fs.ErrNotExist
	}
	return []byte(content), nil
}

func (h *fakeServer) Stat(path string) (fs.FileInfo, error) {
	h.mutex.Lock()
	defer h.mutex.Unlock()
	if size, ok := h.sizes[path]; ok {
		return fakeInfo{size: size}, nil
	}
	if _, ok := h.files[path]; ok || h.directories[path] {
		return fakeInfo{}, nil
	}
	return nil, fs.ErrNotExist
}

func (h *fakeServer) Glob(string) ([]string, error)       { return nil, nil }
func (h *fakeServer) DiskUsedPercent(string) (int, error) { return 0, nil }

func (h *fakeServer) WriteFile(path string, content []byte, _ os.FileMode) error {
	h.mutex.Lock()
	defer h.mutex.Unlock()
	h.ran = append(h.ran, "write "+path)
	h.files[path] = string(content)
	return nil
}

func (h *fakeServer) Remove(path string) error {
	h.mutex.Lock()
	defer h.mutex.Unlock()
	if _, ok := h.sizes[path]; ok {
		h.ran = append(h.ran, "remove "+path)
		h.root.FreeBytes += h.allocated[path]
		delete(h.sizes, path)
		delete(h.allocated, path)
		delete(h.signatures, path)
	}
	delete(h.files, path)
	return nil
}

func (h *fakeServer) Filesystem(path string) (Space, error) {
	h.mutex.Lock()
	defer h.mutex.Unlock()
	if path == h.paths.Mount {
		if _, ok := h.mounts[path]; !ok {
			return Space{}, errors.New("not mounted in this fake")
		}
		used := h.used + GiB + h.sizes[path+"/"+heldName]
		return Space{SizeBytes: h.mountSize, FreeBytes: h.mountSize - used}, nil
	}
	return h.root, nil
}

func (h *fakeServer) Extend(path string, size int64) error {
	h.mutex.Lock()
	defer h.mutex.Unlock()
	h.ran = append(h.ran, fmt.Sprintf("extend %s %d", path, size))
	added := size - h.sizes[path]
	h.sizes[path] = size
	return h.take(path, added)
}

// take allocates bytes of the root to a file, or gives them back.
func (h *fakeServer) take(path string, bytes int64) error {
	if bytes > h.root.FreeBytes {
		return errors.New("no space left on device")
	}
	h.root.FreeBytes -= bytes
	h.allocated[path] += bytes
	return nil
}

func (h *fakeServer) Hold(held, loopFile string, size int64) error {
	h.mutex.Lock()
	defer h.mutex.Unlock()
	if err := h.take(loopFile, h.sizes[held]-size); err != nil {
		return err
	}
	h.sizes[held] = size
	return nil
}

func (h *fakeServer) Settle(held, loopFile string) error {
	h.mutex.Lock()
	defer h.mutex.Unlock()
	return h.take(loopFile, h.sizes[loopFile]-h.sizes[held]-h.allocated[loopFile])
}

func (h *fakeServer) DeviceNumber(path string) (string, error) {
	h.mutex.Lock()
	defer h.mutex.Unlock()
	if loop, ok := h.loops[path]; ok {
		return loop.number, nil
	}
	if number, ok := h.numbers[path]; ok {
		return number, nil
	}
	if h.linkAfter > 0 {
		// udev links the device after this many more looks.
		if h.linkAfter--; h.linkAfter == 0 {
			h.numbers[path] = h.linkNumber
		}
	}
	return "", fmt.Errorf("%s: no such device", path)
}

func (h *fakeServer) ForgetLoop(device string) error {
	h.mutex.Lock()
	defer h.mutex.Unlock()
	h.ran = append(h.ran, "forget "+device)
	return nil
}

func (h *fakeServer) DisableDiscard(device string) error {
	h.mutex.Lock()
	defer h.mutex.Unlock()
	h.ran = append(h.ran, "no discard on "+device)
	h.loops[device].discard = false
	return nil
}

func (h *fakeServer) Preallocate(path string, size int64) error {
	h.mutex.Lock()
	defer h.mutex.Unlock()
	if !h.directories[filepath.Dir(path)] {
		return fmt.Errorf("open %s: no such file or directory", path)
	}
	if size > h.root.FreeBytes {
		return errors.New("no space left on device")
	}
	h.ran = append(h.ran, fmt.Sprintf("preallocate %s %d", path, size))
	h.root.FreeBytes -= size
	h.sizes[path], h.allocated[path] = size, size
	return nil
}

func (h *fakeServer) Rename(from, to string) error {
	h.mutex.Lock()
	defer h.mutex.Unlock()
	h.ran = append(h.ran, "rename "+from+" "+to)
	h.sizes[to], h.allocated[to] = h.sizes[from], h.allocated[from]
	delete(h.sizes, from)
	delete(h.allocated, from)
	return nil
}

func (h *fakeServer) SetImmutable(path string, immutable bool) error {
	h.mutex.Lock()
	defer h.mutex.Unlock()
	h.ran = append(h.ran, fmt.Sprintf("immutable %s %t", path, immutable))
	h.immutable[path] = immutable
	return nil
}

func (h *fakeServer) AllocatedBytes(path string) (int64, error) {
	h.mutex.Lock()
	defer h.mutex.Unlock()
	return h.allocated[path], nil
}

// readOnly are the commands that look without changing anything.
var readOnly = []string{"losetup --list", "wipefs --no-act", "systemctl is-", "systemctl show", "xfs_info", "journalctl"}

func (h *fakeServer) Run(_ context.Context, name string, args ...string) ([]byte, error) {
	h.mutex.Lock()
	defer h.mutex.Unlock()
	command := strings.Join(append([]string{name}, args...), " ")
	if slices.ContainsFunc(h.failing, func(prefix string) bool { return strings.HasPrefix(command, prefix) }) {
		h.ran = append(h.ran, command)
		return nil, errors.New(name + ": exit status 1")
	}
	if !slices.ContainsFunc(readOnly, func(prefix string) bool { return strings.HasPrefix(command, prefix) }) {
		h.ran = append(h.ran, command)
	}
	last := ""
	if len(args) > 0 {
		last = args[len(args)-1]
	}
	switch {
	case command == "losetup --list --json --output NAME,BACK-MAJ:MIN":
		return h.listBackings(), nil
	case strings.HasPrefix(command, "losetup --list"):
		return h.listLoops(last), nil
	case strings.HasPrefix(command, "losetup --find"):
		device := fmt.Sprintf("/dev/loop%d", len(h.loops)+3)
		h.loops[device] = &fakeLoop{file: last, number: fmt.Sprintf("7:%d", len(h.loops)+3), dio: !h.noDirectIO,
			size: h.sizes[last], discard: true}
		return []byte(device + "\n"), nil
	case strings.HasPrefix(command, "losetup --detach"):
		delete(h.loops, last)
		if h.releasedLoops {
			return nil, errors.New("losetup --detach " + last + ": exit status 1: losetup: " + last +
				": detach failed: No such device or address")
		}
	case strings.HasPrefix(command, "losetup --set-capacity"):
		h.loops[last].size = h.sizes[h.loops[last].file]
	case strings.HasPrefix(command, "wipefs --no-act"):
		if len(h.signatures[h.backing(last)]) == 0 {
			return nil, nil
		}
		return json.Marshal(map[string][]Signature{"signatures": h.signatures[h.backing(last)]})
	case strings.HasPrefix(command, "wipefs --all"):
		delete(h.signatures, h.backing(last))
	case name == "mkfs.xfs":
		h.signatures[h.backing(last)] = []Signature{{Type: "xfs", Label: Label}}
	case name == "mkdir":
		h.directories[last] = true
	case name == "rmdir" && !h.immutable[last] && len(args) == 2:
		delete(h.directories, last)
	case name == "mount":
		h.mounts[last] = h.numberOf(args[len(args)-2])
		h.mountSize = h.sizeOf(args[len(args)-2])
	case name == "umount":
		if h.busy {
			return nil, errors.New("umount: target is busy")
		}
		delete(h.mounts, last)
	case name == "xfs_growfs":
		for device, loop := range h.loops {
			if h.mounts[last] == loop.number {
				h.mountSize = h.sizeOf(device)
			}
		}
	case name == "xfs_info":
		return []byte("meta-data=/dev/loop3 isize=512 agcount=4\n= crc=1 finobt=1, sparse=1, rmapbt=1\n= reflink=1\n"), nil
	case command == "systemctl enable --now "+UnitName:
		h.enabled[UnitName], h.active[UnitName] = true, true
	case command == "systemctl disable --now "+UnitName:
		delete(h.enabled, UnitName)
		delete(h.active, UnitName)
	case command == "systemctl is-enabled "+UnitName && !h.enabled[UnitName],
		command == "systemctl is-active "+UnitName && !h.active[UnitName]:
		return nil, errors.New("exit status 1")
	// systemd's own lines about the unit, which follow the program's, come with --unit alone.
	case name == "journalctl" && slices.Contains(args, "--unit"):
		return []byte("fastploy-volumes.service: Scheduled restart job, restart counter is at 3.\n"), nil
	case name == "journalctl":
		return []byte("volume filesystem not mounted: /dev/loop3 over /var/lib/fastploy/volumes.img: direct I/O is off\n"), nil
	}
	return nil, nil
}

func (h *fakeServer) listLoops(file string) []byte {
	type row struct {
		Name   string `json:"name"`
		Number string `json:"maj:min"`
	}
	rows := []row{}
	for _, name := range slices.Sorted(maps.Keys(h.loops)) {
		if h.loops[name].file == file {
			rows = append(rows, row{name, h.loops[name].number})
		}
	}
	if len(rows) == 0 {
		return nil
	}
	data, _ := json.Marshal(map[string][]row{"loopdevices": rows})
	return data
}

func (h *fakeServer) listBackings() []byte {
	type row struct {
		Name    string `json:"name"`
		Backing string `json:"back-maj:min"`
	}
	rows := []row{}
	for _, name := range slices.Sorted(maps.Keys(h.loops)) {
		rows = append(rows, row{name, h.loops[name].backing})
	}
	data, _ := json.Marshal(map[string][]row{"loopdevices": rows})
	return data
}

// backing is the loop device's backing file, or the device itself.
func (h *fakeServer) backing(device string) string {
	if loop, ok := h.loops[device]; ok {
		return loop.file
	}
	return device
}

func (h *fakeServer) numberOf(device string) string {
	if loop, ok := h.loops[device]; ok {
		return loop.number
	}
	return h.numbers[device]
}

func (h *fakeServer) sizeOf(device string) int64 {
	if loop, ok := h.loops[device]; ok {
		return loop.size
	}
	return 200 * GiB
}

func (h *fakeServer) mutations() []string {
	h.mutex.Lock()
	defer h.mutex.Unlock()
	ran := slices.Clone(h.ran)
	h.ran = nil
	return ran
}

var ctx = context.Background()
