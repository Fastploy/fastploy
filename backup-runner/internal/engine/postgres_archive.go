// SPDX-License-Identifier: Apache-2.0

package engine

import (
	"bufio"
	"bytes"
	"errors"
	"fmt"
	"io"
)

// maxArchiveHead bounds what is kept in memory of an archive's table of contents: past it, a restore brings no
// permissions back.
const maxArchiveHead = 128 << 20

// archiveEntry is one object in a pg_dump archive's table of contents.
type archiveEntry struct {
	id         int64
	tag        string
	kind       string // such as TABLE or ACL
	definition string
	drop       string
	schema     string
	owner      string
	depends    []string
}

// errUnknownArchive is an archive whose table of contents this package cannot read, though pg_restore may.
var errUnknownArchive = errors.New("unknown pg_dump archive")

// readArchive reads the table of contents at the start of a pg_dump custom archive, and answers the whole archive to
// read again, also with errUnknownArchive. The format is PostgreSQL's pg_backup_archiver.c.
func readArchive(archive io.Reader) ([]archiveEntry, io.Reader, error) {
	source := &failingReader{source: archive}
	buffered := bufio.NewReaderSize(source, 64<<10)
	head := &bytes.Buffer{}
	reader := &archiveReader{source: io.TeeReader(io.LimitReader(buffered, maxArchiveHead), head)}
	entries, err := reader.entries()
	if source.err != nil && source.err != io.EOF {
		return nil, nil, source.err
	}
	if err != nil {
		err = fmt.Errorf("%w: %w", errUnknownArchive, err)
	}
	return entries, io.MultiReader(head, buffered), err
}

// failingReader fails again as it first failed, so nothing reads on past a damaged part.
type failingReader struct {
	source io.Reader
	err    error
}

func (r *failingReader) Read(data []byte) (int, error) {
	if r.err != nil {
		return 0, r.err
	}
	count, err := r.source.Read(data)
	r.err = err
	return count, err
}

// archiveReader keeps the first error, after which it reads only zero values.
type archiveReader struct {
	source  io.Reader
	minor   byte
	intSize int
	err     error
}

func (r *archiveReader) entries() ([]archiveEntry, error) {
	if string(r.bytes(5)) != "PGDMP" {
		return nil, errors.Join(errors.New("not a pg_dump archive"), r.err)
	}
	version := r.bytes(3)
	// 1.14 is what PostgreSQL 12 writes; 1.16, 17 to 19.
	if r.err == nil && (version[0] != 1 || version[1] < 14 || version[1] > 16) {
		return nil, fmt.Errorf("unknown pg_dump archive version %d.%d", version[0], version[1])
	}
	sizes := r.bytes(3)
	if r.err != nil {
		return nil, r.err
	}
	r.minor, r.intSize = version[1], int(sizes[0])
	offsetSize, format := int(sizes[1]), sizes[2]
	if r.intSize < 4 || r.intSize > 8 || offsetSize > 8 || format != 1 {
		return nil, errors.New("not a pg_dump custom archive")
	}
	if r.minor >= 15 {
		r.bytes(1) // The compression's algorithm, before its level.
	} else {
		r.int()
	}
	for range 7 {
		r.int() // When it was made.
	}
	for range 3 {
		r.string() // The database, its version and pg_dump's.
	}
	entries := []archiveEntry{}
	for range r.int() {
		entry := archiveEntry{id: r.int()}
		r.int()
		r.string()
		r.string()
		entry.tag, entry.kind = r.string(), r.string()
		r.int()
		entry.definition, entry.drop = r.string(), r.string()
		r.string()
		entry.schema = r.string()
		r.string()
		r.string()
		if r.minor >= 16 {
			r.int()
		}
		entry.owner = r.string()
		r.string()
		for r.err == nil {
			id, present := r.optionalString()
			if !present {
				break
			}
			entry.depends = append(entry.depends, id)
		}
		r.bytes(1 + offsetSize)
		if r.err != nil {
			return nil, r.err
		}
		entries = append(entries, entry)
	}
	return entries, r.err
}

func (r *archiveReader) bytes(count int) []byte {
	if r.err != nil {
		return make([]byte, min(count, 8))
	}
	read := &bytes.Buffer{}
	if _, err := io.CopyN(read, r.source, int64(count)); err != nil {
		r.err = fmt.Errorf("read the archive's table of contents: %w", err)
		return make([]byte, min(count, 8))
	}
	return read.Bytes()
}

// int is a sign, then the number, its lowest byte first.
func (r *archiveReader) int() int64 {
	raw := r.bytes(1 + r.intSize)
	if r.err != nil {
		return 0
	}
	var value int64
	for index := r.intSize; index > 0; index-- {
		value = value<<8 | int64(raw[index])
	}
	if raw[0] != 0 {
		return -value
	}
	return value
}

func (r *archiveReader) string() string {
	value, _ := r.optionalString()
	return value
}

func (r *archiveReader) optionalString() (string, bool) {
	length := r.int()
	if r.err != nil || length < 0 {
		return "", false
	}
	if length > maxArchiveHead {
		r.err = errors.New("the archive's table of contents is damaged")
		return "", false
	}
	return string(r.bytes(int(length))), true
}
