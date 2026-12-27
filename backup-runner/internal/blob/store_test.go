// SPDX-License-Identifier: Apache-2.0

package blob_test

import (
	"bytes"
	"context"
	"errors"
	"io"
	"testing"

	"github.com/fastploy/fastploy/backup-runner/internal/blob"
	"github.com/fastploy/fastploy/backup-runner/internal/blob/blobtest"
)

func TestStoreRoundTripsAStreamAcrossProviderSafeMultipartObjects(t *testing.T) {
	t.Parallel()

	backend := blobtest.New()
	store, err := blob.NewStore(backend, blob.Options{PartSize: 64, MaxPartsPerObject: 2})
	if err != nil {
		t.Fatalf("create store: %v", err)
	}
	source := bytes.Repeat([]byte("bounded-memory-backup"), 40)

	result, err := store.Put(context.Background(), "organizations/org-a/backups/run-a.data", bytes.NewReader(source))
	if err != nil {
		t.Fatalf("put stream: %v", err)
	}
	if result.Size != int64(len(source)) {
		t.Fatalf("size = %d, want %d", result.Size, len(source))
	}

	reader, err := store.Open(context.Background(), "organizations/org-a/backups/run-a.data")
	if err != nil {
		t.Fatalf("open stream: %v", err)
	}
	defer reader.Close()
	restored, err := io.ReadAll(reader)
	if err != nil {
		t.Fatalf("read stream: %v", err)
	}
	if !bytes.Equal(restored, source) {
		t.Fatal("restored stream differs from source")
	}

	keys := backend.Keys()
	if len(keys) < 3 || keys[len(keys)-1] != "organizations/org-a/backups/run-a.data.parts" {
		t.Fatalf("expected rolled objects and completion manifest, got %v", keys)
	}
}

func TestStoreRejectsAChangedObjectBeforeReturningRestoredBytes(t *testing.T) {
	t.Parallel()

	backend := blobtest.New()
	store, err := blob.NewStore(backend, blob.Options{PartSize: 64, MaxPartsPerObject: 2})
	if err != nil {
		t.Fatal(err)
	}
	key := "organizations/org-a/backups/corrupt.data"
	if _, err := store.Put(context.Background(), key, bytes.NewReader(bytes.Repeat([]byte("authenticated"), 40))); err != nil {
		t.Fatal(err)
	}

	corrupted, _ := backend.Object(key + ".part000001")
	corrupted[0] ^= 0xff
	if err := backend.PutObject(context.Background(), key+".part000001", corrupted, ""); err != nil {
		t.Fatal(err)
	}
	reader, err := store.Open(context.Background(), key)
	if err != nil {
		t.Fatal(err)
	}
	defer reader.Close()
	if _, err := io.ReadAll(reader); err == nil {
		t.Fatal("changed backup object was accepted")
	}
}

func TestStoreTakesOneRequestForAStreamThatFitsOnePart(t *testing.T) {
	t.Parallel()
	for _, stored := range []struct {
		name          string
		size, objects int
		writes        int
	}{
		// Each also writes its manifest.
		{"empty", 0, 1, 2},
		{"less than a part", 40, 1, 2},
		{"exactly one part", 64, 1, 4},
		{"two parts", 100, 1, 5},
		{"exactly one object", 128, 1, 5},
		{"a second object of one part", 130, 2, 6},
	} {
		t.Run(stored.name, func(t *testing.T) {
			t.Parallel()
			backend := blobtest.New()
			store, err := blob.NewStore(backend, blob.Options{PartSize: 64, MaxPartsPerObject: 2})
			if err != nil {
				t.Fatal(err)
			}
			source := bytes.Repeat([]byte("w"), stored.size)
			result, err := store.Put(t.Context(), "organizations/org-a/small.data", bytes.NewReader(source))
			if err != nil {
				t.Fatal(err)
			}
			if result.Parts != stored.objects || result.Size != int64(stored.size) {
				t.Fatalf("stored %d bytes in %d objects, want %d in %d", result.Size, result.Parts, stored.size, stored.objects)
			}
			if writes := backend.Writes(); writes != stored.writes {
				t.Fatalf("took %d requests, want %d", writes, stored.writes)
			}
			reader, err := store.Open(t.Context(), "organizations/org-a/small.data")
			if err != nil {
				t.Fatal(err)
			}
			if body, err := io.ReadAll(reader); err != nil || !bytes.Equal(body, source) {
				t.Fatalf("read %d bytes (%v), want what was stored", len(body), err)
			}
			if pending := backend.PendingUploads(); pending != 0 {
				t.Fatalf("%d multipart uploads were left open", pending)
			}
		})
	}
}

func TestStoreCancellationAbortsMultipartAndLeavesNoCommittedObjects(t *testing.T) {
	t.Parallel()

	ctx, cancel := context.WithCancel(context.Background())
	backend := blobtest.New()
	backend.CancelAfterFirstPart = cancel
	store, err := blob.NewStore(backend, blob.Options{PartSize: 64, MaxPartsPerObject: 2})
	if err != nil {
		t.Fatal(err)
	}
	_, err = store.Put(ctx, "organizations/org-a/backups/canceled.data", bytes.NewReader(bytes.Repeat([]byte("cancel"), 100)))
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled upload error = %v", err)
	}
	if keys := backend.Keys(); len(keys) != 0 {
		t.Fatalf("canceled upload left objects: %v", keys)
	}
	if pending := backend.PendingUploads(); pending != 0 {
		t.Fatalf("canceled upload left multipart sessions: %d", pending)
	}
}
