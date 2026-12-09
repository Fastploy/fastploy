// SPDX-License-Identifier: Apache-2.0

// Package blobtest provides an in-memory blob.Backend for tests.
package blobtest

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"slices"
	"strings"
	"sync"

	"github.com/fastploy/fastploy/backup-runner/internal/blob"
)

var _ blob.Backend = (*Backend)(nil)

type Backend struct {
	// BeginErr, when set, is returned by BeginMultipart.
	BeginErr error
	// CancelAfterFirstPart, when set, is called once after the first part upload.
	CancelAfterFirstPart context.CancelFunc

	mu      sync.Mutex
	objects map[string][]byte
	uploads map[string]map[int][]byte
}

func New() *Backend {
	return &Backend{objects: map[string][]byte{}, uploads: map[string]map[int][]byte{}}
}

func (b *Backend) PutObject(_ context.Context, key string, data []byte, _ string) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.objects[key] = bytes.Clone(data)
	return nil
}

func (b *Backend) BeginMultipart(_ context.Context, key string) (string, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.BeginErr != nil {
		return "", b.BeginErr
	}
	id := "upload:" + key
	b.uploads[id] = map[int][]byte{}
	return id, nil
}

func (b *Backend) PutPart(_ context.Context, _ string, uploadID string, number int, data []byte) (string, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.uploads[uploadID][number] = bytes.Clone(data)
	if b.CancelAfterFirstPart != nil {
		b.CancelAfterFirstPart()
		b.CancelAfterFirstPart = nil
	}
	return fmt.Sprintf("etag-%d", number), nil
}

func (b *Backend) CompleteMultipart(_ context.Context, key, uploadID string, parts []blob.CompletedPart) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	sorted := slices.SortedFunc(slices.Values(parts), func(x, y blob.CompletedPart) int { return x.Number - y.Number })
	var body []byte
	for _, part := range sorted {
		body = append(body, b.uploads[uploadID][part.Number]...)
	}
	b.objects[key] = body
	delete(b.uploads, uploadID)
	return nil
}

func (b *Backend) AbortMultipart(_ context.Context, _, uploadID string) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	delete(b.uploads, uploadID)
	return nil
}

func (b *Backend) OpenObject(_ context.Context, key string) (io.ReadCloser, error) {
	body, ok := b.Object(key)
	if !ok {
		return nil, blob.ErrObjectNotFound
	}
	return io.NopCloser(bytes.NewReader(body)), nil
}

func (b *Backend) ObjectExists(_ context.Context, key string) (bool, error) {
	_, ok := b.Object(key)
	return ok, nil
}

func (b *Backend) DeleteObjects(_ context.Context, keys []string) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	for _, key := range keys {
		delete(b.objects, key)
	}
	return nil
}

func (b *Backend) ListObjects(_ context.Context, prefix string) ([]string, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	keys := make([]string, 0)
	for key := range b.objects {
		if strings.HasPrefix(key, prefix) {
			keys = append(keys, key)
		}
	}
	slices.Sort(keys)
	return keys, nil
}

// Keys returns every stored object key in sorted order.
func (b *Backend) Keys() []string {
	keys, _ := b.ListObjects(context.Background(), "")
	return keys
}

// Object returns a copy of a stored object.
func (b *Backend) Object(key string) ([]byte, bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	body, ok := b.objects[key]
	return bytes.Clone(body), ok
}

// PendingUploads reports multipart uploads that were neither completed nor aborted.
func (b *Backend) PendingUploads() int {
	b.mu.Lock()
	defer b.mu.Unlock()
	return len(b.uploads)
}
