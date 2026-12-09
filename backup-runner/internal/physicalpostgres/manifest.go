// SPDX-License-Identifier: Apache-2.0
// Adapted from Databasus PostgreSQL physical backup manifest reconstruction.
// Modified by Fastploy for Cluster-local streaming and FPBACK02 encryption.

package physicalpostgres

import (
	"archive/tar"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

type manifestFileEntry struct {
	Path        string
	Size        int64
	ModTime     time.Time
	ChecksumHex string
}

type serializeManifestInput struct {
	Files      []manifestFileEntry
	SystemID   uint64
	TimelineID string
	StartLSN   string
	StopLSN    string
}

var rawWALSegmentPattern = regexp.MustCompile(`^pg_wal/[0-9A-F]{24}$`)

func walkTarForManifest(reader io.Reader) ([]manifestFileEntry, error) {
	archive := tar.NewReader(reader)
	hasher := sha256.New()
	var entries []manifestFileEntry
	for {
		header, err := archive.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, fmt.Errorf("read pg_basebackup tar header: %w", err)
		}
		if header.Typeflag != tar.TypeReg || header.Name == "backup_manifest" || rawWALSegmentPattern.MatchString(header.Name) {
			continue
		}
		hasher.Reset()
		if _, err := io.Copy(hasher, archive); err != nil {
			return nil, fmt.Errorf("hash pg_basebackup tar entry %q: %w", header.Name, err)
		}
		entries = append(entries, manifestFileEntry{
			Path: header.Name, Size: header.Size, ModTime: header.ModTime,
			ChecksumHex: hex.EncodeToString(hasher.Sum(nil)),
		})
	}
	if len(entries) == 0 {
		return nil, errors.New("pg_basebackup stream contained no manifest files")
	}
	return entries, nil
}

func serializeManifest(input serializeManifestInput) ([]byte, error) {
	if input.SystemID == 0 || input.StartLSN == "" || input.StopLSN == "" {
		return nil, errors.New("backup manifest coordinates are incomplete")
	}
	timeline, err := strconv.Atoi(input.TimelineID)
	if err != nil || timeline < 1 {
		return nil, errors.New("backup manifest timeline is invalid")
	}
	var body bytes.Buffer
	write := func(value string) { _, _ = body.WriteString(value) }
	write(`{ "PostgreSQL-Backup-Manifest-Version": 2,` + "\n")
	write(`"System-Identifier": ` + strconv.FormatUint(input.SystemID, 10) + ",\n")
	write(`"Files": [`)
	for index, file := range input.Files {
		if index == 0 {
			write("\n")
		} else {
			write(",\n")
		}
		path, err := escapeJSONString(file.Path)
		if err != nil {
			return nil, fmt.Errorf("escape manifest path %q: %w", file.Path, err)
		}
		write(`{ "Path": ` + path + `, "Size": ` + strconv.FormatInt(file.Size, 10))
		write(`, "Last-Modified": "` + file.ModTime.UTC().Format("2006-01-02 15:04:05") + ` GMT"`)
		write(`, "Checksum-Algorithm": "SHA256", "Checksum": "` + file.ChecksumHex + `" }`)
	}
	write("\n],\n")
	write(`"WAL-Ranges": [` + "\n")
	write(fmt.Sprintf(`{ "Timeline": %d, "Start-LSN": "%s", "End-LSN": "%s" }`, timeline, input.StartLSN, input.StopLSN))
	write("\n],\n")
	digest := sha256.Sum256(body.Bytes())
	write(`"Manifest-Checksum": "` + hex.EncodeToString(digest[:]) + `"}` + "\n")
	return body.Bytes(), nil
}

func escapeJSONString(value string) (string, error) {
	if !utf8.ValidString(value) {
		return "", errors.New("non-UTF-8 PostgreSQL path is unsupported")
	}
	var output strings.Builder
	_ = output.WriteByte('"')
	for index := range len(value) {
		character := value[index]
		switch character {
		case '\b':
			_, _ = output.WriteString(`\b`)
		case '\f':
			_, _ = output.WriteString(`\f`)
		case '\n':
			_, _ = output.WriteString(`\n`)
		case '\r':
			_, _ = output.WriteString(`\r`)
		case '\t':
			_, _ = output.WriteString(`\t`)
		case '"':
			_, _ = output.WriteString(`\"`)
		case '\\':
			_, _ = output.WriteString(`\\`)
		default:
			if character < 0x20 {
				_, _ = output.WriteString(fmt.Sprintf(`\u%04x`, character))
			} else {
				_ = output.WriteByte(character)
			}
		}
	}
	_ = output.WriteByte('"')
	return output.String(), nil
}
