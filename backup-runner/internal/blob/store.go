// SPDX-License-Identifier: Apache-2.0
// Adapted from Databasus. Modified by Fastploy to isolate the provider-safe
// multipart protocol behind a small storage Interface.

package blob

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"hash"
	"io"
	"path"
	"strings"
)

const (
	defaultPartSize          = 16 * 1024 * 1024
	defaultMaxPartsPerObject = 1000
	manifestVersion          = 1
	manifestSuffix           = ".parts"
)

var ErrObjectNotFound = errors.New("object not found")

// ErrObjectDamaged is an object whose content is not what its completion manifest says was stored.
var ErrObjectDamaged = errors.New("object differs from what was stored")

type CompletedPart struct {
	Number int
	ETag   string
}

type Backend interface {
	PutObject(ctx context.Context, key string, data []byte, contentType string) error
	BeginMultipart(ctx context.Context, key string) (string, error)
	PutPart(ctx context.Context, key, uploadID string, number int, data []byte) (string, error)
	CompleteMultipart(ctx context.Context, key, uploadID string, parts []CompletedPart) error
	AbortMultipart(ctx context.Context, key, uploadID string) error
	OpenObject(ctx context.Context, key string) (io.ReadCloser, error)
	ObjectExists(ctx context.Context, key string) (bool, error)
	DeleteObjects(ctx context.Context, keys []string) error
	ListObjects(ctx context.Context, prefix string) ([]string, error)
}

type Options struct {
	PartSize          int
	MaxPartsPerObject int
}

type Store struct {
	backend           Backend
	partSize          int
	maxPartsPerObject int
}

type PutResult struct {
	Size   int64
	SHA256 string
	Parts  int
}

type manifest struct {
	Version   int            `json:"version"`
	TotalSize int64          `json:"totalSize"`
	SHA256    string         `json:"sha256"`
	Parts     []manifestPart `json:"parts"`
}

type manifestPart struct {
	Key    string `json:"key"`
	Size   int64  `json:"size"`
	SHA256 string `json:"sha256"`
}

func NewStore(backend Backend, options Options) (*Store, error) {
	if backend == nil {
		return nil, errors.New("storage backend is required")
	}
	if options.PartSize == 0 {
		options.PartSize = defaultPartSize
	}
	if options.MaxPartsPerObject == 0 {
		options.MaxPartsPerObject = defaultMaxPartsPerObject
	}
	if options.PartSize < 1 {
		return nil, errors.New("part size must be positive")
	}
	if options.MaxPartsPerObject < 1 {
		return nil, errors.New("max parts per object must be positive")
	}
	return &Store{
		backend:           backend,
		partSize:          options.PartSize,
		maxPartsPerObject: options.MaxPartsPerObject,
	}, nil
}

// Put stores the stream as objects of up to partSize*maxPartsPerObject bytes and a manifest that names them, which is
// written last: an object without its manifest was never completed.
func (s *Store) Put(ctx context.Context, key string, source io.Reader) (PutResult, error) {
	if err := validateKey(key); err != nil {
		return PutResult{}, err
	}
	if source == nil {
		return PutResult{}, errors.New("source is required")
	}
	if err := ctx.Err(); err != nil {
		return PutResult{}, fmt.Errorf("upload canceled before start: %w", err)
	}

	wholeHasher := sha256.New()
	stream := io.TeeReader(source, wholeHasher)
	buffer := make([]byte, s.partSize)
	stored := make([]string, 0)
	completion := manifest{Version: manifestVersion}
	fail := func(err error) (PutResult, error) {
		if len(stored) > 0 {
			_ = s.backend.DeleteObjects(context.WithoutCancel(ctx), stored)
		}
		return PutResult{}, err
	}

	for ended := false; !ended; {
		var part manifestPart
		var err error
		part, ended, err = s.putNextObject(ctx, key, len(completion.Parts)+1, stream, buffer)
		if err != nil {
			return fail(err)
		}
		if part.Key == "" {
			break
		}
		stored = append(stored, part.Key)
		completion.Parts = append(completion.Parts, part)
		completion.TotalSize += part.Size
	}

	completion.SHA256 = hex.EncodeToString(wholeHasher.Sum(nil))
	body, err := json.Marshal(completion)
	if err != nil {
		return fail(fmt.Errorf("marshal completion manifest: %w", err))
	}
	if err := s.backend.PutObject(ctx, manifestObjectKey(key), body, "application/json"); err != nil {
		return fail(fmt.Errorf("write completion manifest: %w", err))
	}
	return PutResult{Size: completion.TotalSize, SHA256: completion.SHA256, Parts: len(completion.Parts)}, nil
}

// putNextObject stores the next object of the stream and answers whether the stream ended in it. A stream that ends
// within the first part takes one request instead of a multipart upload's three, as storage is paid by the request.
// An empty stream is stored as one empty object; a stream that ended with the object before stores nothing here.
func (s *Store) putNextObject(ctx context.Context, key string, index int, stream io.Reader, buffer []byte) (manifestPart, bool, error) {
	objectKey := partObjectKey(key, index)
	first, ended, err := readPart(ctx, stream, buffer)
	if err != nil {
		return manifestPart{}, false, err
	}
	if !ended {
		return s.putMultipart(ctx, objectKey, stream, buffer)
	}
	if len(first) == 0 && index > 1 {
		return manifestPart{}, true, nil
	}
	if err := s.backend.PutObject(ctx, objectKey, first, "application/octet-stream"); err != nil {
		return manifestPart{}, false, fmt.Errorf("upload object %s: %w", objectKey, err)
	}
	sum := sha256.Sum256(first)
	return manifestPart{Key: objectKey, Size: int64(len(first)), SHA256: hex.EncodeToString(sum[:])}, true, nil
}

// putMultipart stores an object whose first part fills the buffer, up to maxPartsPerObject parts of the stream.
func (s *Store) putMultipart(ctx context.Context, objectKey string, stream io.Reader, buffer []byte) (manifestPart, bool, error) {
	uploadID, err := s.backend.BeginMultipart(ctx, objectKey)
	if err != nil {
		return manifestPart{}, false, fmt.Errorf("begin multipart object %s: %w", objectKey, err)
	}
	fail := func(err error) (manifestPart, bool, error) {
		_ = s.backend.AbortMultipart(context.WithoutCancel(ctx), objectKey, uploadID)
		return manifestPart{}, false, err
	}
	hasher := sha256.New()
	stored := manifestPart{Key: objectKey}
	completed := make([]CompletedPart, 0)
	part, ended := buffer, false
	for number := 1; len(part) > 0; number++ {
		etag, err := s.backend.PutPart(ctx, objectKey, uploadID, number, part)
		if err != nil {
			return fail(fmt.Errorf("upload part %d of %s: %w", number, objectKey, err))
		}
		_, _ = hasher.Write(part)
		stored.Size += int64(len(part))
		completed = append(completed, CompletedPart{Number: number, ETag: etag})
		if ended || number == s.maxPartsPerObject {
			break
		}
		if part, ended, err = readPart(ctx, stream, buffer); err != nil {
			return fail(err)
		}
	}
	if err := s.backend.CompleteMultipart(ctx, objectKey, uploadID, completed); err != nil {
		return fail(fmt.Errorf("complete multipart object %s: %w", objectKey, err))
	}
	stored.SHA256 = hex.EncodeToString(hasher.Sum(nil))
	return stored, ended, nil
}

// readPart fills the buffer from the stream, and answers what it read and whether the stream ended.
func readPart(ctx context.Context, stream io.Reader, buffer []byte) ([]byte, bool, error) {
	if err := ctx.Err(); err != nil {
		return nil, false, fmt.Errorf("upload canceled: %w", err)
	}
	length, err := io.ReadFull(stream, buffer)
	if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
		return buffer[:length], true, nil
	}
	if err != nil {
		return nil, false, fmt.Errorf("read backup stream: %w", err)
	}
	return buffer, false, nil
}

func (s *Store) Open(ctx context.Context, key string) (io.ReadCloser, error) {
	if err := validateKey(key); err != nil {
		return nil, err
	}
	completion, err := s.readManifest(ctx, key)
	if err != nil {
		return nil, err
	}
	return &verifiedReader{
		ctx:      ctx,
		backend:  s.backend,
		manifest: completion,
		hasher:   sha256.New(),
	}, nil
}

// OpenHalfReplaced opens an object of one part without checking it against its completion manifest, which still
// describes the object's earlier content when the writer ended between storing the part and the manifest. The caller
// verifies what it reads.
func (s *Store) OpenHalfReplaced(ctx context.Context, key string) (io.ReadCloser, error) {
	if err := validateKey(key); err != nil {
		return nil, err
	}
	return s.backend.OpenObject(ctx, partObjectKey(key, 1))
}

func (s *Store) List(ctx context.Context, prefix string) ([]string, error) {
	if err := validateKey(strings.TrimSuffix(prefix, "/") + "/placeholder"); err != nil {
		return nil, err
	}
	return s.backend.ListObjects(ctx, prefix)
}

func (s *Store) PutSmall(ctx context.Context, key string, body []byte, contentType string) error {
	if err := validateKey(key); err != nil {
		return err
	}
	if len(body) > 8*1024*1024 {
		return errors.New("small object exceeds 8 MiB")
	}
	return s.backend.PutObject(ctx, key, body, contentType)
}

func (s *Store) ReadSmall(ctx context.Context, key string) ([]byte, error) {
	if err := validateKey(key); err != nil {
		return nil, err
	}
	reader, err := s.backend.OpenObject(ctx, key)
	if err != nil {
		return nil, err
	}
	defer reader.Close()
	body, err := io.ReadAll(io.LimitReader(reader, 8*1024*1024+1))
	if err != nil {
		return nil, err
	}
	if len(body) > 8*1024*1024 {
		return nil, errors.New("small object exceeds 8 MiB")
	}
	return body, nil
}

func (s *Store) DeleteSmall(ctx context.Context, key string) error {
	if err := validateKey(key); err != nil {
		return err
	}
	return s.backend.DeleteObjects(ctx, []string{key})
}

func (s *Store) Delete(ctx context.Context, key string) error {
	if err := validateKey(key); err != nil {
		return err
	}
	completion, err := s.readManifest(ctx, key)
	if err != nil {
		if errors.Is(err, ErrObjectNotFound) {
			return nil
		}
		return err
	}
	keys := make([]string, 0, len(completion.Parts)+1)
	for _, part := range completion.Parts {
		keys = append(keys, part.Key)
	}
	keys = append(keys, manifestObjectKey(key))
	if err := s.backend.DeleteObjects(ctx, keys); err != nil {
		return fmt.Errorf("delete backup objects: %w", err)
	}
	return nil
}

func (s *Store) readManifest(ctx context.Context, key string) (manifest, error) {
	manifestKey := manifestObjectKey(key)
	exists, err := s.backend.ObjectExists(ctx, manifestKey)
	if err != nil {
		return manifest{}, fmt.Errorf("check completion manifest: %w", err)
	}
	if !exists {
		return manifest{}, ErrObjectNotFound
	}
	reader, err := s.backend.OpenObject(ctx, manifestKey)
	if err != nil {
		return manifest{}, fmt.Errorf("open completion manifest: %w", err)
	}
	defer reader.Close()
	body, err := io.ReadAll(io.LimitReader(reader, 8*1024*1024))
	if err != nil {
		return manifest{}, fmt.Errorf("read completion manifest: %w", err)
	}
	var completion manifest
	if err := json.Unmarshal(body, &completion); err != nil {
		return manifest{}, fmt.Errorf("parse completion manifest: %w", err)
	}
	if completion.Version != manifestVersion || len(completion.Parts) == 0 {
		return manifest{}, errors.New("unsupported or empty completion manifest")
	}
	for index, part := range completion.Parts {
		if part.Key != partObjectKey(key, index+1) || part.Size < 0 || len(part.SHA256) != sha256.Size*2 {
			return manifest{}, errors.New("invalid completion manifest part")
		}
	}
	if len(completion.SHA256) != sha256.Size*2 || completion.TotalSize < 0 {
		return manifest{}, errors.New("invalid completion manifest totals")
	}
	return completion, nil
}

type verifiedReader struct {
	ctx         context.Context
	backend     Backend
	manifest    manifest
	index       int
	current     io.ReadCloser
	partHasher  hash.Hash
	hasher      hash.Hash
	partRead    int64
	totalRead   int64
	terminalErr error
}

func (r *verifiedReader) Read(destination []byte) (int, error) {
	if r.terminalErr != nil {
		return 0, r.terminalErr
	}
	for {
		if err := r.ctx.Err(); err != nil {
			return 0, err
		}
		if r.current == nil {
			if r.index >= len(r.manifest.Parts) {
				if err := r.verifyTotals(); err != nil {
					r.terminalErr = err
					return 0, err
				}
				return 0, io.EOF
			}
			reader, err := r.backend.OpenObject(r.ctx, r.manifest.Parts[r.index].Key)
			if err != nil {
				return 0, fmt.Errorf("open backup part %s: %w", r.manifest.Parts[r.index].Key, err)
			}
			r.current = reader
			r.partHasher = sha256.New()
			r.partRead = 0
		}

		n, err := r.current.Read(destination)
		if n > 0 {
			_, _ = r.partHasher.Write(destination[:n])
			_, _ = r.hasher.Write(destination[:n])
			r.partRead += int64(n)
			r.totalRead += int64(n)
		}
		if errors.Is(err, io.EOF) {
			if verifyErr := r.finishPart(); verifyErr != nil {
				r.terminalErr = verifyErr
				return n, verifyErr
			}
			if n > 0 {
				return n, nil
			}
			continue
		}
		if err != nil {
			return n, fmt.Errorf("read backup part: %w", err)
		}
		return n, nil
	}
}

func (r *verifiedReader) Close() error {
	if r.current == nil {
		return nil
	}
	err := r.current.Close()
	r.current = nil
	return err
}

func (r *verifiedReader) finishPart() error {
	part := r.manifest.Parts[r.index]
	_ = r.current.Close()
	r.current = nil
	if r.partRead != part.Size {
		return fmt.Errorf("%w: backup part %s size mismatch: expected %d, read %d", ErrObjectDamaged, part.Key, part.Size, r.partRead)
	}
	if actual := hex.EncodeToString(r.partHasher.Sum(nil)); actual != part.SHA256 {
		return fmt.Errorf("%w: backup part %s checksum mismatch", ErrObjectDamaged, part.Key)
	}
	r.index++
	return nil
}

func (r *verifiedReader) verifyTotals() error {
	if r.totalRead != r.manifest.TotalSize {
		return fmt.Errorf("%w: backup size mismatch: expected %d, read %d", ErrObjectDamaged, r.manifest.TotalSize, r.totalRead)
	}
	if actual := hex.EncodeToString(r.hasher.Sum(nil)); actual != r.manifest.SHA256 {
		return fmt.Errorf("%w: backup checksum mismatch", ErrObjectDamaged)
	}
	return nil
}

func validateKey(key string) error {
	if key == "" || strings.HasPrefix(key, "/") || strings.Contains(key, "\\") {
		return errors.New("invalid backup object key")
	}
	clean := path.Clean(key)
	if clean != key || clean == "." || strings.HasPrefix(clean, "../") || strings.Contains(clean, "/../") {
		return errors.New("invalid backup object key")
	}
	return nil
}

func partObjectKey(baseKey string, objectIndex int) string {
	return fmt.Sprintf("%s.part%06d", baseKey, objectIndex)
}

func manifestObjectKey(baseKey string) string {
	return baseKey + manifestSuffix
}
