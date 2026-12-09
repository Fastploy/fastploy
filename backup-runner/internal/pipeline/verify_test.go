// SPDX-License-Identifier: Apache-2.0

package pipeline_test

import (
	"bytes"
	"context"
	"testing"

	"github.com/google/uuid"

	"github.com/fastploy/fastploy/backup-runner/internal/blob"
	"github.com/fastploy/fastploy/backup-runner/internal/blob/blobtest"
	"github.com/fastploy/fastploy/backup-runner/internal/cryptostream"
	"github.com/fastploy/fastploy/backup-runner/internal/pipeline"
)

func TestVerifyReadsAndAuthenticatesTheEntireArtifact(t *testing.T) {
	artifactID := uuid.MustParse("055fd0ee-3e46-4f89-85e9-c3b36f0a6d5e")
	backend := blobtest.New()
	store, err := blob.NewStore(backend, blob.Options{PartSize: 32, MaxPartsPerObject: 2})
	if err != nil {
		t.Fatal(err)
	}
	var encrypted bytes.Buffer
	writer, err := cryptostream.NewWriter(&encrypted, "recovery-key", artifactID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := writer.Write(bytes.Repeat([]byte("verified"), 30)); err != nil {
		t.Fatal(err)
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := store.Put(context.Background(), "artifact.data", &encrypted); err != nil {
		t.Fatal(err)
	}

	if err := pipeline.Verify(context.Background(), pipeline.VerifyInput{
		ArtifactID: artifactID, Codec: pipeline.CodecNone, ObjectKey: "artifact.data", RecoveryKey: "recovery-key", Store: store,
	}); err != nil {
		t.Fatal(err)
	}
}
