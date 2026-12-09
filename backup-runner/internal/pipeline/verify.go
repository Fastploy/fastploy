// SPDX-License-Identifier: Apache-2.0

package pipeline

import (
	"context"
	"errors"
	"fmt"
	"io"

	"github.com/google/uuid"

	"github.com/fastploy/fastploy/backup-runner/internal/blob"
	"github.com/fastploy/fastploy/backup-runner/internal/cryptostream"
)

type VerifyInput struct {
	ArtifactID  uuid.UUID
	Codec       Codec
	ObjectKey   string
	RecoveryKey string
	Store       *blob.Store
}

func Verify(ctx context.Context, input VerifyInput) error {
	if input.ArtifactID == uuid.Nil {
		return errors.New("artifact ID is required")
	}
	if input.ObjectKey == "" || input.RecoveryKey == "" || input.Store == nil {
		return errors.New("object key, recovery key, and store are required")
	}
	encrypted, err := input.Store.Open(ctx, input.ObjectKey)
	if err != nil {
		return fmt.Errorf("open backup artifact: %w", err)
	}
	defer encrypted.Close()
	decrypted, err := cryptostream.NewReader(encrypted, input.RecoveryKey, input.ArtifactID)
	if err != nil {
		return err
	}
	decoded, err := input.Codec.decoder(decrypted)
	if err != nil {
		return fmt.Errorf("create backup decoder: %w", err)
	}
	defer decoded.Close()
	if _, err := io.Copy(io.Discard, decoded); err != nil {
		return fmt.Errorf("verify backup payload: %w", err)
	}
	if _, err := io.Copy(io.Discard, decrypted); err != nil {
		return fmt.Errorf("authenticate backup completion: %w", err)
	}
	return nil
}
