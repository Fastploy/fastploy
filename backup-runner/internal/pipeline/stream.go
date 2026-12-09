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

// StreamInput is a Backup whose data a Go function writes rather than a command, such as a Volume's archive.
type StreamInput struct {
	ArtifactID  uuid.UUID
	Codec       Codec
	ObjectKey   string
	RecoveryKey string
	Store       *blob.Store
}

// BackupStream encodes, encrypts and stores what write writes, as Backup does with a command's output. Whatever fails,
// the source, the codec, the encryption or the storage, nothing is left stored under the key.
func BackupStream(ctx context.Context, input StreamInput, write func(context.Context, io.Writer) error) (BackupResult,
	error) {
	if input.ArtifactID == uuid.Nil || input.ObjectKey == "" || input.RecoveryKey == "" || input.Store == nil {
		return BackupResult{}, errors.New("artifact ID, object key, recovery key, and store are required")
	}
	runCtx, cancel := context.WithCancelCause(ctx)
	defer cancel(nil)
	storageReader, storageWriter := io.Pipe()
	encryptionWriter, err := cryptostream.NewWriter(storageWriter, input.RecoveryKey, input.ArtifactID)
	if err != nil {
		return BackupResult{}, errors.Join(err, storageReader.Close())
	}
	encodedWriter, err := input.Codec.encoder(encryptionWriter)
	if err != nil {
		return BackupResult{}, errors.Join(err, storageReader.Close())
	}
	stored := make(chan storeResult, 1)
	go func() {
		result, storeErr := input.Store.Put(runCtx, input.ObjectKey, storageReader)
		if storeErr != nil {
			storeErr = errors.Join(ErrStorageFailed, storeErr)
			cancel(storeErr)
		}
		_ = storageReader.CloseWithError(storeErr)
		stored <- storeResult{result: result, err: storeErr}
	}()
	counted := &countingWriter{writer: encodedWriter}
	writeErr := write(runCtx, counted)
	sourceFailed := writeErr != nil && context.Cause(runCtx) == nil
	if sourceFailed {
		writeErr = fmt.Errorf("%w: %w", ErrSourceFailed, writeErr)
	}
	closeCodecErr := encodedWriter.Close()
	closeEncryptionErr := encryptionWriter.Close()
	_ = storageWriter.CloseWithError(errors.Join(writeErr, closeCodecErr, closeEncryptionErr))
	storeOutcome := <-stored
	if sourceFailed {
		// The storage only failed because the source closed it: the source's error is the one to report.
		storeOutcome.err = nil
	}
	if err := errors.Join(storeOutcome.err, writeErr, closeCodecErr, closeEncryptionErr); err != nil {
		_ = input.Store.Delete(context.WithoutCancel(ctx), input.ObjectKey)
		return BackupResult{}, err
	}
	return BackupResult{RawBytes: counted.written, StoredBytes: storeOutcome.result.Size,
		SHA256: storeOutcome.result.SHA256, Objects: storeOutcome.result.Parts}, nil
}

// RestoreStream opens, decrypts and decodes a stored Backup for read, then reads the rest of the encrypted stream,
// which authenticates its end: data that read cleanly from a truncated or altered Backup still fails here.
func RestoreStream(ctx context.Context, input StreamInput, read func(context.Context, io.Reader) error) error {
	if input.ArtifactID == uuid.Nil || input.ObjectKey == "" || input.RecoveryKey == "" || input.Store == nil {
		return errors.New("artifact ID, object key, recovery key, and store are required")
	}
	encrypted, err := input.Store.Open(ctx, input.ObjectKey)
	if err != nil {
		return fmt.Errorf("%w: open backup artifact: %w", ErrStorageFailed, err)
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
	if err := read(ctx, decoded); err != nil {
		return err
	}
	if _, err := io.Copy(io.Discard, decoded); err != nil {
		return fmt.Errorf("authenticate backup completion: %w", err)
	}
	if _, err := io.Copy(io.Discard, decrypted); err != nil {
		return fmt.Errorf("authenticate backup completion: %w", err)
	}
	return nil
}

// ErrSourceFailed is a Backup whose source, not its storage, failed: a file that could not be read.
var ErrSourceFailed = errors.New("backup source failed")

type countingWriter struct {
	writer  io.Writer
	written int64
}

func (c *countingWriter) Write(data []byte) (int, error) {
	n, err := c.writer.Write(data)
	c.written += int64(n)
	return n, err
}
