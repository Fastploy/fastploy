package image

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
)

const (
	// temporarySuffix ends the name an image has while it is written, protoSuffix its mkfs.xfs proto file's after it.
	temporarySuffix = ".tmp"
	protoSuffix     = ".proto"
)

// errBeingWritten is a file another process of the Agent, such as `fastploy-agent repair`, still writes.
var errBeingWritten = errors.New("is still being written")

// claim makes an empty temporary file and locks it until it is closed. The kernel drops the lock of a process that
// was killed, so a lock tells an image being written from a leftover, whichever process writes it.
func claim(temporary string) (*os.File, error) {
	for {
		if err := removeUnlocked(temporary); err != nil {
			return nil, err
		}
		file, err := os.OpenFile(temporary, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
		if err != nil {
			return nil, err
		}
		if err := syscall.Flock(int(file.Fd()), syscall.LOCK_EX); err != nil {
			return nil, errors.Join(err, file.Close())
		}
		if names(temporary, file) {
			return file, nil
		}
		// Another process took the file for a leftover before its lock.
		file.Close()
	}
}

// removeUnlocked removes a file unless a process holds its lock, which answers errBeingWritten. One that does not
// exist is already removed.
func removeUnlocked(path string) error {
	file, err := os.Open(path)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	defer file.Close()
	if err := syscall.Flock(int(file.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		if errors.Is(err, syscall.EWOULDBLOCK) {
			return &os.PathError{Op: "remove", Path: path, Err: errBeingWritten}
		}
		return err
	}
	if !names(path, file) {
		return nil
	}
	return removeIfExists(path)
}

// names is whether path still names the open file.
func names(path string, file *os.File) bool {
	opened, err := file.Stat()
	if err != nil {
		return false
	}
	named, err := os.Stat(path)
	return err == nil && os.SameFile(named, opened)
}

// clearLeftovers removes what an Agent killed while it made an image left: the temporary file, its proto file, and a
// snapshot without its record, which nothing can read or name. It answers the full size of what it could not remove,
// such as an image another process still writes. Callers hold s.mu, so none is this process's.
func (s *Store) clearLeftovers() (int64, error) {
	var left int64
	for _, directory := range []string{filepath.Dir(s.files.volumeImage("x")), filepath.Dir(s.files.snapshotImage("x"))} {
		entries, err := os.ReadDir(directory)
		if err != nil {
			return 0, err
		}
		for _, entry := range entries {
			path := filepath.Join(directory, entry.Name())
			if !s.isLeftover(path) {
				continue
			}
			size, err := sizeOf(path)
			if err != nil {
				return 0, err
			}
			if err := removeUnlocked(path); err != nil {
				s.log.Warn("an unfinished image stays and counts as used", "image", path, "bytes", size, "error", err)
				left += size
				continue
			}
			s.log.Info("removed an unfinished image an interrupted copy left", "image", path, "bytes", size)
		}
	}
	return left, nil
}

// isLeftover is whether a file under v/ or s/ is one only a killed Agent leaves, or an image being written.
func (s *Store) isLeftover(path string) bool {
	if strings.HasSuffix(path, ".img"+temporarySuffix) {
		return true
	}
	if image, isProto := strings.CutSuffix(path, protoSuffix); isProto {
		_, err := os.Stat(image)
		return errors.Is(err, fs.ErrNotExist)
	}
	snapshot, isImage := strings.CutSuffix(filepath.Base(path), ".img")
	if !isImage || path != s.files.snapshotImage(snapshot) {
		return false
	}
	_, err := os.Stat(s.files.snapshotRecord(snapshot))
	return errors.Is(err, fs.ErrNotExist)
}

// unrecordedBytes is the full size of the images without a record: a volume whose Agent was killed before it wrote
// the record, and a returned copy whose checksum is still being read.
func (s *Store) unrecordedBytes(volumes []Volume, returned []Returned) (int64, error) {
	recorded := make([]string, 0, len(volumes)+len(returned))
	for _, volume := range volumes {
		recorded = append(recorded, volume.Name)
	}
	for _, copy := range returned {
		recorded = append(recorded, copy.Name)
	}
	var sum int64
	for _, imageOf := range []func(string) string{s.files.volumeImage, s.files.returnedImage} {
		images, err := imageNames(filepath.Dir(imageOf("x")))
		if err != nil {
			return 0, err
		}
		for _, name := range images {
			if slices.Contains(recorded, name) {
				continue
			}
			size, err := sizeOf(imageOf(name))
			if err != nil {
				return 0, err
			}
			sum += size
		}
	}
	return sum, nil
}

// sizeOf is a file's full size, its holes included; 0 for one that does not exist.
func sizeOf(path string) (int64, error) {
	info, err := os.Stat(path)
	if errors.Is(err, fs.ErrNotExist) {
		return 0, nil
	}
	if err != nil {
		return 0, err
	}
	return info.Size(), nil
}
