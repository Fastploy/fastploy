package runtime

import (
	"archive/tar"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	pathpkg "path"
	"slices"
	"time"

	"golang.org/x/sys/unix"
)

// archiveSource is the file or directory an archive holds: its name in a directory opened inside a container's root.
type archiveSource struct {
	parent int
	name   string
}

// openArchive opens path inside the root directory (a container's /proc/<pid>/root).
func openArchive(root, path string) (*archiveSource, error) {
	rootFD, err := unix.Open(root, unix.O_PATH|unix.O_DIRECTORY|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, fmt.Errorf("the container's root cannot be opened: %v", err)
	}
	defer unix.Close(rootFD)
	return openArchiveIn(rootFD, path)
}

// openArchiveIn opens the directory holding path inside root as the container resolves it: every symlink on the way is
// followed with root as "/", so neither an absolute link nor ".." ever leaves root. The last element is not followed:
// a symlink is archived as one.
func openArchiveIn(root int, path string) (*archiveSource, error) {
	directory, name := pathpkg.Split(path)
	if name == "" {
		name = "."
	}
	parent, err := openInRoot(root, directory)
	if err != nil {
		return nil, notExist(err)
	}
	var stat unix.Stat_t
	if err := unix.Fstatat(parent, name, &stat, unix.AT_SYMLINK_NOFOLLOW); err != nil {
		_ = unix.Close(parent)
		return nil, notExist(err)
	}
	return &archiveSource{parent: parent, name: name}, nil
}

// openInRoot opens a directory with openat2's RESOLVE_IN_ROOT, trying again when a rename raced the resolution.
func openInRoot(root int, directory string) (int, error) {
	how := &unix.OpenHow{Flags: unix.O_PATH | unix.O_DIRECTORY | unix.O_CLOEXEC,
		Resolve: unix.RESOLVE_IN_ROOT | unix.RESOLVE_NO_MAGICLINKS}
	for attempt := 0; ; attempt++ {
		fd, err := unix.Openat2(root, directory, how)
		if !errors.Is(err, unix.EAGAIN) || attempt == 2 {
			return fd, err
		}
	}
}

// notExist makes a missing element, or one that is no directory, fs.ErrNotExist.
func notExist(err error) error {
	if errors.Is(err, unix.ENOENT) || errors.Is(err, unix.ENOTDIR) {
		return fmt.Errorf("%w: %v", fs.ErrNotExist, err)
	}
	return err
}

func (a *archiveSource) write(archive *tar.Writer) error {
	return (&tarWalk{archive: archive, buffer: make([]byte, 32<<10)}).entry(a.parent, a.name, a.name)
}

func (a *archiveSource) close() { _ = unix.Close(a.parent) }

// tarWalk writes entries to the archive as it walks, each relative to the directory that holds it and never through a
// symlink.
type tarWalk struct {
	archive *tar.Writer
	buffer  []byte
}

// entry writes name, in the directory dir, as as: a directory with everything in it, a regular file, or a symlink.
// Sockets, devices and FIFOs are left out, as is an entry removed or replaced while the walk reaches it.
func (w *tarWalk) entry(dir int, name, as string) error {
	var stat unix.Stat_t
	if err := unix.Fstatat(dir, name, &stat, unix.AT_SYMLINK_NOFOLLOW); err != nil {
		return vanished(err)
	}
	switch stat.Mode & unix.S_IFMT {
	case unix.S_IFDIR:
		return w.directory(dir, name, as)
	case unix.S_IFREG:
		return w.file(dir, name, as)
	case unix.S_IFLNK:
		return w.symlink(dir, name, as, &stat)
	}
	return nil
}

func (w *tarWalk) directory(dir int, name, as string) error {
	fd, err := unix.Openat(dir, name, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
	if err != nil {
		return vanished(err)
	}
	directory := os.NewFile(uintptr(fd), as)
	defer directory.Close()
	var stat unix.Stat_t
	if err := unix.Fstat(fd, &stat); err != nil {
		return err
	}
	if err := w.archive.WriteHeader(header(as+"/", &stat, tar.TypeDir)); err != nil {
		return err
	}
	names, err := directory.Readdirnames(-1)
	if err != nil {
		return err
	}
	slices.Sort(names)
	for _, child := range names {
		if err := w.entry(fd, child, as+"/"+child); err != nil {
			return err
		}
	}
	return nil
}

// file copies a regular file. O_NONBLOCK keeps a file replaced by a FIFO meanwhile from blocking the open; it is then
// left out.
func (w *tarWalk) file(dir int, name, as string) error {
	fd, err := unix.Openat(dir, name, unix.O_RDONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_NOCTTY|unix.O_CLOEXEC, 0)
	if err != nil {
		return vanished(err)
	}
	file := os.NewFile(uintptr(fd), as)
	defer file.Close()
	var stat unix.Stat_t
	if err := unix.Fstat(fd, &stat); err != nil {
		return err
	}
	if stat.Mode&unix.S_IFMT != unix.S_IFREG {
		return nil
	}
	entry := header(as, &stat, tar.TypeReg)
	entry.Size = stat.Size
	if err := w.archive.WriteHeader(entry); err != nil {
		return err
	}
	// A file that shrank meanwhile leaves the entry short, which the next header or the archive's end refuses.
	_, err = io.CopyBuffer(w.archive, io.LimitReader(file, stat.Size), w.buffer)
	return err
}

func (w *tarWalk) symlink(dir int, name, as string, stat *unix.Stat_t) error {
	target := make([]byte, unix.PathMax)
	n, err := unix.Readlinkat(dir, name, target)
	if err != nil {
		return vanished(err)
	}
	entry := header(as, stat, tar.TypeSymlink)
	entry.Linkname = string(target[:n])
	return w.archive.WriteHeader(entry)
}

func header(name string, stat *unix.Stat_t, kind byte) *tar.Header {
	return &tar.Header{Typeflag: kind, Name: name, Mode: int64(stat.Mode & 0o7777), Uid: int(stat.Uid),
		Gid: int(stat.Gid), ModTime: time.Unix(stat.Mtim.Unix())}
}

// vanished passes over an entry removed (ENOENT) or replaced by another kind (ENOTDIR, ELOOP for a symlink, EINVAL for
// what is no longer one) while the walk reached it.
func vanished(err error) error {
	if errors.Is(err, unix.ENOENT) || errors.Is(err, unix.ENOTDIR) || errors.Is(err, unix.ELOOP) ||
		errors.Is(err, unix.EINVAL) {
		return nil
	}
	return err
}
