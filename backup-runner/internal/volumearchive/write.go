// SPDX-License-Identifier: Apache-2.0

package volumearchive

import (
	"archive/tar"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// Write archives the tree at root to w: the root directory, then every entry below it in lexical order, each with its
// owner, mode, modification time and extended attributes, a second name of a file as a hard link, and last the
// manifest. Sockets and devices are refused, never left out silently.
func Write(ctx context.Context, root string, w io.Writer) (Summary, error) {
	archive := tar.NewWriter(w)
	writer := &treeWriter{root: root, archive: archive, inodes: map[inode]string{}}
	err := filepath.WalkDir(root, func(path string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		return writer.add(path)
	})
	if err != nil {
		return Summary{}, err
	}
	manifest, err := encodeManifest(Manifest{Version: 1, Entries: writer.entries})
	if err != nil {
		return Summary{}, err
	}
	if err := archive.WriteHeader(&tar.Header{Typeflag: tar.TypeReg, Name: manifestName, Mode: 0o600,
		Size: int64(len(manifest)), Format: tar.FormatPAX,
		PAXRecords: map[string]string{manifestRecord: manifestVersion}}); err != nil {
		return Summary{}, err
	}
	if _, err := io.WriteString(archive, manifest); err != nil {
		return Summary{}, err
	}
	if err := archive.Close(); err != nil {
		return Summary{}, err
	}
	capacity, free, err := filesystemRoom(root)
	if err != nil {
		return Summary{}, fmt.Errorf("reading the size of the Volume: %w", err)
	}
	writer.summary.Excess = excess(writer.taken, capacity, free)
	return writer.summary, nil
}

type treeWriter struct {
	root    string
	archive *tar.Writer
	inodes  map[inode]string
	entries []Entry
	summary Summary
	// taken is what the regular files take, each with blocks of its own.
	taken int64
}

// excess is how much of what the files take apart has no place on a filesystem of this capacity, where they take no
// more than what is used: nothing unless they share blocks. A small filesystem keeps a tenth for its own records.
func excess(taken, capacity, free int64) int64 {
	if taken <= capacity-free {
		return 0
	}
	return max(0, taken-capacity/10*9)
}

func (w *treeWriter) add(path string) error {
	name, err := entryName(w.root, path)
	if err != nil {
		return err
	}
	info, err := os.Lstat(path)
	if err != nil {
		return err
	}
	if info.Mode()&(fs.ModeSocket|fs.ModeNamedPipe|fs.ModeDevice|fs.ModeCharDevice|fs.ModeIrregular) != 0 {
		return fmt.Errorf("%s is a socket, a pipe or a device: %w", name, ErrUnsupported)
	}
	header, err := tar.FileInfoHeader(info, "")
	if err != nil {
		return err
	}
	header.Name, header.Format = name, tar.FormatPAX
	// Names come from the IDs: a restore runs elsewhere, where these names may mean other IDs.
	header.Uname, header.Gname = "", ""
	header.AccessTime, header.ChangeTime = time.Time{}, time.Time{}
	entry := Entry{Name: name}
	if err := w.describe(path, info, header, &entry); err != nil {
		return err
	}
	if err := w.archive.WriteHeader(header); err != nil {
		return err
	}
	if entry.Kind == kindFile {
		if err := w.copyFile(path, info.Size(), &entry); err != nil {
			return err
		}
	}
	w.entries = append(w.entries, entry)
	w.summary.add(entry)
	return nil
}

// describe fills the entry and the header's kind-specific parts: a symlink's target, a file seen before as a hard
// link to its first name, and extended attributes.
func (w *treeWriter) describe(path string, info fs.FileInfo, header *tar.Header, entry *Entry) error {
	switch {
	case info.Mode().IsRegular():
		if first, seen := w.hardLink(info, entry.Name); seen {
			header.Typeflag, header.Linkname, header.Size = tar.TypeLink, first, 0
			entry.Kind, entry.Link = kindHardLink, first
			return nil
		}
		entry.Kind, entry.Size = kindFile, info.Size()
		w.taken += blockBytes(info)
	case info.IsDir():
		entry.Kind = kindDirectory
	case info.Mode()&fs.ModeSymlink != 0:
		target, err := os.Readlink(path)
		if err != nil {
			return err
		}
		header.Linkname, entry.Kind, entry.Link = target, kindSymlink, target
		return nil
	}
	attributes, err := readAttributes(path)
	if err != nil {
		return fmt.Errorf("reading the extended attributes of %s: %w", entry.Name, err)
	}
	for key, value := range attributes {
		if header.PAXRecords == nil {
			header.PAXRecords = map[string]string{}
		}
		header.PAXRecords[xattrPrefix+key] = value
	}
	return nil
}

// copyFile writes the file's content and its SHA-256 into the entry. A file whose size changed while it was read is
// refused: the source is a snapshot, which nothing writes.
func (w *treeWriter) copyFile(path string, size int64, entry *Entry) error {
	file, err := os.Open(path)
	if err != nil {
		return err
	}
	defer file.Close()
	hash := sha256.New()
	copied, err := io.Copy(io.MultiWriter(w.archive, hash), io.LimitReader(file, size))
	if err != nil {
		return err
	}
	if copied != size {
		return fmt.Errorf("%s changed while it was read", entry.Name)
	}
	entry.SHA256 = hex.EncodeToString(hash.Sum(nil))
	return nil
}

// entryName is path's name in the archive: "./" for the root, the relative path below it, with a slash after a
// directory's.
func entryName(root, path string) (string, error) {
	relative, err := filepath.Rel(root, path)
	if err != nil {
		return "", err
	}
	if relative == "." {
		return rootName, nil
	}
	if strings.HasPrefix(relative, "..") {
		return "", errors.New("an entry outside the root")
	}
	return filepath.ToSlash(relative), nil
}
