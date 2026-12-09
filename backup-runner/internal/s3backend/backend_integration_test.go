// SPDX-License-Identifier: Apache-2.0

package s3backend_test

import (
	"bytes"
	"context"
	"io"
	"os"
	"testing"

	"github.com/fastploy/fastploy/backup-runner/internal/blob"
	"github.com/fastploy/fastploy/backup-runner/internal/s3backend"
)

func TestS3BackendStreamsAndDeletesAProviderSafeArtifact(t *testing.T) {
	endpoint := os.Getenv("FASTPLOY_TEST_S3_ENDPOINT")
	if endpoint == "" {
		t.Skip("FASTPLOY_TEST_S3_ENDPOINT is not set")
	}

	backend, err := s3backend.New(s3backend.Config{
		Endpoint:     endpoint,
		Region:       envOr("FASTPLOY_TEST_S3_REGION", "us-east-1"),
		Bucket:       envOr("FASTPLOY_TEST_S3_BUCKET", "fastploy-backups"),
		AccessKey:    envOr("FASTPLOY_TEST_S3_ACCESS_KEY", "fastploy-test"),
		SecretKey:    envOr("FASTPLOY_TEST_S3_SECRET_KEY", "fastploy-test-secret"),
		UsePathStyle: true,
	})
	if err != nil {
		t.Fatalf("create S3 backend: %v", err)
	}
	ctx := context.Background()
	if err := backend.TestConnection(ctx); err != nil {
		t.Fatalf("test S3 connection: %v", err)
	}

	store, err := blob.NewStore(backend, blob.Options{PartSize: 5 * 1024 * 1024, MaxPartsPerObject: 2})
	if err != nil {
		t.Fatalf("create blob store: %v", err)
	}
	source := bytes.Repeat([]byte("s3-stream"), 2_000_000)
	key := "organizations/integration/backups/roundtrip.data"
	if _, err := store.Put(ctx, key, bytes.NewReader(source)); err != nil {
		t.Fatalf("put artifact: %v", err)
	}
	reader, err := store.Open(ctx, key)
	if err != nil {
		t.Fatalf("open artifact: %v", err)
	}
	restored, err := io.ReadAll(reader)
	_ = reader.Close()
	if err != nil {
		t.Fatalf("read artifact: %v", err)
	}
	if !bytes.Equal(restored, source) {
		t.Fatal("S3 restored bytes differ from source")
	}
	if err := store.Delete(ctx, key); err != nil {
		t.Fatalf("delete artifact: %v", err)
	}
	if _, err := store.Open(ctx, key); err == nil {
		t.Fatal("deleted artifact remains readable")
	}
}

func envOr(name, fallback string) string {
	if value := os.Getenv(name); value != "" {
		return value
	}
	return fallback
}
