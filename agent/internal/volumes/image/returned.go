package image

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"time"
)

// Returned is meta/returned/<name>.json: a volume restored on another Server while this one was away,
// kept under returned/ for the control plane to offer for download, and never mounted or started again.
type Returned struct {
	Name       string    `json:"name"`
	SizeBytes  int64     `json:"sizeBytes"`
	Created    time.Time `json:"created"`
	ReturnedAt time.Time `json:"returnedAt"`
	// SHA256 is the image file's, hexadecimal: what a download's image, once decompressed, matches.
	SHA256 string `json:"sha256"`
}

// Return moves a volume to returned/ with its record and the SHA-256 of its image: a copy the
// control plane restored on another Server, whose writes after the loss are kept apart, never merged. A mounted volume
// is refused, so a container still running it (a Server that kept running, cut off) stops first; a loop device left
// attached without a mount is detached. One already returned answers its record; found is false when the Server holds
// neither the volume nor a returned copy of it.
func (s *Store) Return(ctx context.Context, volume string) (record Returned, found bool, err error) {
	if validName(volume) != nil {
		return Returned{}, false, fmt.Errorf("volume %s %w", volume, ErrNotFound)
	}
	if record, found, err := readRecord[Returned](s.files.returnedRecord(volume)); err != nil || found {
		return record, found, err
	}
	created, found, err := s.moveToReturned(ctx, volume)
	if err != nil || !found {
		return Returned{}, false, err
	}
	image := s.files.returnedImage(volume)
	info, err := os.Stat(image)
	if err != nil {
		return Returned{}, false, err
	}
	// The image is hashed outside the store's lock: nothing else reads or writes returned/.
	sum, err := fileSHA256(ctx, image)
	if err != nil {
		return Returned{}, false, err
	}
	record = Returned{Name: volume, SizeBytes: info.Size(), Created: created, ReturnedAt: time.Now().UTC(),
		SHA256: sum}
	return record, true, writeRecord(s.files.returnedRecord(volume), record)
}

// moveToReturned renames the volume's image into returned/ and removes its volume record, answering when the volume
// was made; found is false when neither v/ nor returned/ holds it. An image already in returned/ without a record (a
// crash between the rename and the record) is taken as it is.
func (s *Store) moveToReturned(ctx context.Context, volume string) (time.Time, bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	image := s.files.volumeImage(volume)
	if _, err := os.Stat(image); errors.Is(err, fs.ErrNotExist) {
		_, err := os.Stat(s.files.returnedImage(volume))
		if errors.Is(err, fs.ErrNotExist) {
			return time.Time{}, false, nil
		}
		return time.Time{}, err == nil, err
	}
	record, _, err := readRecord[Volume](s.files.volumeRecord(volume))
	if err != nil {
		return time.Time{}, false, err
	}
	state, err := imageAttachment(ctx, image)
	if err != nil {
		return time.Time{}, false, err
	}
	if len(state.mounts) > 0 {
		return time.Time{}, false, fmt.Errorf("volume %s %w: it is mounted at %v", volume, ErrInUse, state.mounts)
	}
	if state.attached {
		if _, err := run(ctx, "losetup", "--detach", state.loop.Name); err != nil {
			return time.Time{}, false, err
		}
	}
	if err := os.Rename(image, s.files.returnedImage(volume)); err != nil {
		return time.Time{}, false, err
	}
	if err := syncDirectory(filepath.Dir(s.files.returnedImage(volume))); err != nil {
		return time.Time{}, false, err
	}
	return record.Created, true, s.remove(image, s.files.volumeRecord(volume))
}

// OpenReturned opens a returned copy's image for reading, with its record.
func (s *Store) OpenReturned(volume string) (*os.File, Returned, error) {
	if validName(volume) != nil {
		return nil, Returned{}, fmt.Errorf("returned copy %s %w", volume, ErrNotFound)
	}
	record, found, err := readRecord[Returned](s.files.returnedRecord(volume))
	if err != nil || !found {
		return nil, Returned{}, errors.Join(err, fmt.Errorf("returned copy %s %w", volume, ErrNotFound))
	}
	file, err := os.Open(s.files.returnedImage(volume))
	return file, record, err
}

// deleteReturned removes a returned copy's image and record; one that does not exist needs nothing.
func (s *Store) deleteReturned(volume string) error {
	return s.remove(s.files.returnedImage(volume), s.files.returnedRecord(volume))
}

// returnedUsage lists the returned copies, each with the bytes it takes.
func (s *Store) returnedUsage() ([]ReturnedUsage, error) {
	records, err := readRecords[Returned](s.files.returnedRecordDirectory())
	if err != nil {
		return nil, err
	}
	usage := make([]ReturnedUsage, 0, len(records))
	for _, record := range records {
		allocated, err := allocatedOf(s.files.returnedImage(record.Name))
		if err != nil {
			continue
		}
		usage = append(usage, ReturnedUsage{Returned: record, AllocatedBytes: allocated})
	}
	return usage, nil
}

// ReturnedUsage is one returned copy.
type ReturnedUsage struct {
	Returned
	AllocatedBytes int64
}

// fileSHA256 is the SHA-256 of a file, hexadecimal; it stops when ctx ends.
func fileSHA256(ctx context.Context, path string) (string, error) {
	file, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer file.Close()
	hash := sha256.New()
	if _, err := io.Copy(hash, readerWithContext{ctx: ctx, reader: file}); err != nil {
		return "", err
	}
	return hex.EncodeToString(hash.Sum(nil)), nil
}

// readerWithContext ends a read once its context ended.
type readerWithContext struct {
	ctx    context.Context
	reader io.Reader
}

func (r readerWithContext) Read(p []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	return r.reader.Read(p)
}
