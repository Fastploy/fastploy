// SPDX-License-Identifier: Apache-2.0

package archive

import (
	"archive/tar"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"slices"
	"strings"
	"time"
)

// holeChunk is how much of a file the receiver checks for zeros at once: a run of zeros this long is left a hole, so a
// sparse file comes back sparse and fits the Volume it came from.
const holeChunk = 64 << 10

// Extract writes an archive into root, an empty directory (a new volume's root): every entry with its owner, mode,
// modification time and extended attributes, each regular file checked against the manifest. One that fails leaves
// root half-written; the caller discards it.
func Extract(ctx context.Context, r io.Reader, root string) (Summary, error) {
	target, err := os.OpenRoot(root)
	if err != nil {
		return Summary{}, err
	}
	defer target.Close()
	return read(ctx, r, &extractor{root: target})
}

func read(ctx context.Context, r io.Reader, extract *extractor) (Summary, error) {
	archive := tar.NewReader(r)
	var entries []Entry
	var summary Summary
	for {
		if err := ctx.Err(); err != nil {
			return Summary{}, err
		}
		header, err := archive.Next()
		if errors.Is(err, io.EOF) {
			return Summary{}, fmt.Errorf("%w: it ends without a manifest", ErrMismatch)
		}
		if err != nil {
			return Summary{}, err
		}
		if _, last := header.PAXRecords[manifestRecord]; last {
			return finish(archive, header, entries, extract, summary)
		}
		entry, err := readEntry(archive, header, extract)
		if err != nil {
			return Summary{}, fmt.Errorf("%s: %w", header.Name, err)
		}
		entries = append(entries, entry)
		summary.add(entry)
	}
}

// finish checks the entries against the manifest, that nothing follows it, and sets the directories' times last.
func finish(archive *tar.Reader, header *tar.Header, entries []Entry, extract *extractor, summary Summary) (Summary,
	error) {
	if header.Typeflag != tar.TypeReg || header.Size > maxManifestBytes {
		return Summary{}, fmt.Errorf("%w: its manifest is not a file of at most %d bytes", ErrMismatch, maxManifestBytes)
	}
	content, err := io.ReadAll(archive)
	if err != nil {
		return Summary{}, err
	}
	manifest, err := decodeManifest(string(content))
	if err != nil {
		return Summary{}, err
	}
	if _, err := archive.Next(); !errors.Is(err, io.EOF) {
		return Summary{}, fmt.Errorf("%w: entries follow its manifest", ErrMismatch)
	}
	if err := compare(entries, manifest); err != nil {
		return Summary{}, err
	}
	if err := extract.directoryTimes(); err != nil {
		return Summary{}, err
	}
	// The digest of what this side read, which compare found equal to the manifest the sender wrote.
	encoded, err := encodeManifest(Manifest{Version: 1, Entries: entries})
	if err != nil {
		return Summary{}, err
	}
	summary.Manifest = digest(encoded)
	return summary, nil
}

// readEntry reads and writes one entry, and describes it as the manifest does.
func readEntry(archive *tar.Reader, header *tar.Header, extract *extractor) (Entry, error) {
	name, err := cleanName(header.Name)
	if err != nil {
		return Entry{}, err
	}
	entry := Entry{Name: name}
	switch header.Typeflag {
	case tar.TypeReg:
		entry.Kind, entry.Size = kindFile, header.Size
	case tar.TypeDir:
		entry.Kind = kindDirectory
	case tar.TypeSymlink:
		entry.Kind, entry.Link = kindSymlink, header.Linkname
	case tar.TypeLink:
		entry.Kind, entry.Link = kindHardLink, header.Linkname
	default:
		return Entry{}, fmt.Errorf("%w: an entry of type %q", ErrMismatch, header.Typeflag)
	}
	content := sha256.New()
	if err := extract.write(header, entry, io.TeeReader(archive, content)); err != nil {
		return Entry{}, err
	}
	if entry.Kind == kindFile {
		entry.SHA256 = hex.EncodeToString(content.Sum(nil))
	}
	return entry, nil
}

// cleanName refuses a name that is absolute or climbs out of the root.
func cleanName(name string) (string, error) {
	trimmed := strings.TrimSuffix(name, "/")
	if trimmed == "" || path.IsAbs(trimmed) || path.Clean(trimmed) != trimmed ||
		slices.Contains(strings.Split(trimmed, "/"), "..") {
		return "", fmt.Errorf("%w: the name %q leaves the Volume", ErrMismatch, name)
	}
	return trimmed, nil
}

// extractor writes entries below a root, never outside it: os.Root resolves every name within it.
type extractor struct {
	root        *os.Root
	directories []*tar.Header
}

func (e *extractor) write(header *tar.Header, entry Entry, content io.Reader) error {
	name := entry.Name
	switch entry.Kind {
	case kindDirectory:
		if name != rootName {
			if err := e.root.Mkdir(name, 0o700); err != nil {
				return err
			}
		}
		e.directories = append(e.directories, header)
		return e.settle(name, header, true)
	case kindFile:
		if err := e.writeFile(name, header.Size, content); err != nil {
			return err
		}
		return e.settle(name, header, false)
	case kindSymlink:
		if err := e.root.Symlink(header.Linkname, name); err != nil {
			return err
		}
		return e.root.Lchown(name, header.Uid, header.Gid)
	case kindHardLink:
		link, err := cleanName(header.Linkname)
		if err != nil {
			return err
		}
		return e.root.Link(link, name)
	}
	return fmt.Errorf("%w: a %s cannot be written", ErrMismatch, entry.Kind)
}

// writeFile writes a regular file, leaving runs of zeros as holes.
func (e *extractor) writeFile(name string, size int64, content io.Reader) error {
	file, err := e.root.OpenFile(name, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	written, copyErr := sparseCopy(file, content)
	if copyErr == nil && written != size {
		copyErr = fmt.Errorf("%w: it holds %d bytes, not %d", ErrMismatch, written, size)
	}
	if copyErr == nil {
		copyErr = file.Truncate(size)
	}
	if copyErr == nil {
		copyErr = file.Sync()
	}
	return errors.Join(copyErr, file.Close())
}

// sparseCopy copies content into file, seeking over every chunk of zeros instead of writing it.
func sparseCopy(file *os.File, content io.Reader) (int64, error) {
	buffer := make([]byte, holeChunk)
	zeros := make([]byte, holeChunk)
	var written int64
	for {
		n, err := io.ReadFull(content, buffer)
		if n > 0 {
			if bytes.Equal(buffer[:n], zeros[:n]) {
				if _, err := file.Seek(int64(n), io.SeekCurrent); err != nil {
					return written, err
				}
			} else if _, err := file.Write(buffer[:n]); err != nil {
				return written, err
			}
			written += int64(n)
		}
		if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
			return written, nil
		}
		if err != nil {
			return written, err
		}
	}
}

// settle gives a file or a directory its owner, then its mode (a chown clears set-ID bits), its extended attributes
// and, for a file, its modification time; a directory's time is set once everything in it was written.
func (e *extractor) settle(name string, header *tar.Header, directory bool) error {
	if err := e.root.Lchown(name, header.Uid, header.Gid); err != nil {
		return err
	}
	if err := e.root.Chmod(name, fs.FileMode(header.Mode).Perm()|setBits(header.Mode)); err != nil {
		return err
	}
	attributes := map[string]string{}
	for key, value := range header.PAXRecords {
		if attribute, ok := strings.CutPrefix(key, xattrPrefix); ok {
			attributes[attribute] = value
		}
	}
	if len(attributes) > 0 {
		file, err := e.root.Open(name)
		if err != nil {
			return err
		}
		err = writeAttributes(file, attributes)
		if err := errors.Join(err, file.Close()); err != nil {
			return fmt.Errorf("restoring extended attributes: %w", err)
		}
	}
	if directory {
		return nil
	}
	return e.root.Chtimes(name, time.Time{}, header.ModTime)
}

// directoryTimes sets each directory's modification time, deepest first, once nothing more is written in it.
func (e *extractor) directoryTimes() error {
	for index := len(e.directories) - 1; index >= 0; index-- {
		header := e.directories[index]
		name, _ := cleanName(header.Name)
		if err := e.root.Chtimes(name, time.Time{}, header.ModTime); err != nil {
			return err
		}
	}
	return nil
}

// setBits are the set-user-ID, set-group-ID and sticky bits of a tar mode, as an fs.FileMode.
func setBits(mode int64) fs.FileMode {
	var bits fs.FileMode
	if mode&0o4000 != 0 {
		bits |= fs.ModeSetuid
	}
	if mode&0o2000 != 0 {
		bits |= fs.ModeSetgid
	}
	if mode&0o1000 != 0 {
		bits |= fs.ModeSticky
	}
	return bits
}
