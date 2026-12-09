// SPDX-License-Identifier: Apache-2.0

package cryptostream_test

import (
	"bytes"
	"io"
	"testing"

	"github.com/google/uuid"

	"github.com/fastploy/fastploy/backup-runner/internal/cryptostream"
)

func TestEncryptedStreamRoundTripsWithoutMaterializingTheArtifact(t *testing.T) {
	t.Parallel()

	artifactID := uuid.MustParse("42ce1301-fdf1-459a-a1c8-257429586807")
	plaintext := bytes.Repeat([]byte("fastploy-backup-stream\n"), 150_000)
	var ciphertext bytes.Buffer

	writer, err := cryptostream.NewWriter(&ciphertext, "organization-recovery-key", artifactID)
	if err != nil {
		t.Fatalf("create encryption writer: %v", err)
	}
	if _, err := io.Copy(writer, bytes.NewReader(plaintext)); err != nil {
		t.Fatalf("encrypt stream: %v", err)
	}
	if err := writer.Close(); err != nil {
		t.Fatalf("close encryption stream: %v", err)
	}

	reader, err := cryptostream.NewReader(bytes.NewReader(ciphertext.Bytes()), "organization-recovery-key", artifactID)
	if err != nil {
		t.Fatalf("create decryption reader: %v", err)
	}
	restored, err := io.ReadAll(reader)
	if err != nil {
		t.Fatalf("decrypt stream: %v", err)
	}
	if !bytes.Equal(restored, plaintext) {
		t.Fatal("restored stream differs from source")
	}
}
