// SPDX-License-Identifier: Apache-2.0

package pipeline

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strings"

	"github.com/google/uuid"

	"github.com/fastploy/fastploy/backup-runner/internal/blob"
	"github.com/fastploy/fastploy/backup-runner/internal/cryptostream"
	"github.com/fastploy/fastploy/backup-runner/internal/diskfull"
)

const maxCapturedStderr = 64 * 1024

var (
	ErrCommandFailed   = errors.New("database command failed")
	ErrCommandCanceled = errors.New("database command canceled")
	ErrStorageFailed   = errors.New("backup storage failed")
)

type Command struct {
	Binary string
	Args   []string
	Env    []string
	Dir    string
}

type BackupInput struct {
	ArtifactID  uuid.UUID
	Codec       Codec
	Command     Command
	ObjectKey   string
	RecoveryKey string
	Store       *blob.Store
	ObserveRaw  func(io.Reader) error
}

type BackupResult struct {
	RawBytes    int64
	StoredBytes int64
	SHA256      string
	Objects     int
	Stderr      string
}

type storeResult struct {
	result blob.PutResult
	err    error
}

func Backup(ctx context.Context, input BackupInput) (BackupResult, error) {
	if input.ArtifactID == uuid.Nil {
		return BackupResult{}, errors.New("artifact ID is required")
	}
	if input.Command.Binary == "" {
		return BackupResult{}, errors.New("backup command is required")
	}
	if input.ObjectKey == "" || input.RecoveryKey == "" || input.Store == nil {
		return BackupResult{}, errors.New("object key, recovery key, and store are required")
	}

	runCtx, cancel := context.WithCancelCause(ctx)
	defer cancel(nil)

	command := exec.CommandContext(runCtx, input.Command.Binary, input.Command.Args...)
	command.Env = append(os.Environ(), input.Command.Env...)
	command.Dir = input.Command.Dir
	stderr := &boundedBuffer{remaining: maxCapturedStderr}
	command.Stderr = stderr

	stdout, err := command.StdoutPipe()
	if err != nil {
		return BackupResult{}, fmt.Errorf("open backup command stdout: %w", err)
	}
	storageReader, storageWriter := io.Pipe()
	encryptionWriter, err := cryptostream.NewWriter(storageWriter, input.RecoveryKey, input.ArtifactID)
	if err != nil {
		_ = storageReader.Close()
		_ = storageWriter.Close()
		return BackupResult{}, err
	}
	encodedWriter, err := input.Codec.encoder(encryptionWriter)
	if err != nil {
		_ = storageReader.Close()
		_ = storageWriter.Close()
		return BackupResult{}, err
	}

	stored := make(chan storeResult, 1)
	go func() {
		result, storeErr := input.Store.Put(runCtx, input.ObjectKey, storageReader)
		if storeErr != nil {
			storeErr = errors.Join(ErrStorageFailed, storeErr)
		}
		_ = storageReader.CloseWithError(storeErr)
		if storeErr != nil {
			cancel(storeErr)
		}
		stored <- storeResult{result: result, err: storeErr}
	}()

	if err := command.Start(); err != nil {
		_ = storageWriter.CloseWithError(err)
		storeOutcome := <-stored
		return BackupResult{}, errors.Join(fmt.Errorf("start backup command: %w", err), storeOutcome.err)
	}

	rawSource := io.Reader(stdout)
	var observerWriter *io.PipeWriter
	var observed <-chan error
	if input.ObserveRaw != nil {
		observerReader, writer := io.Pipe()
		observerWriter = writer
		observerResult := make(chan error, 1)
		observed = observerResult
		go func() {
			err := input.ObserveRaw(observerReader)
			_ = observerReader.CloseWithError(err)
			observerResult <- err
		}()
		rawSource = io.TeeReader(stdout, observerWriter)
	}

	rawBytes, copyErr := io.Copy(encodedWriter, rawSource)
	if observerWriter != nil {
		_ = observerWriter.CloseWithError(copyErr)
	}
	var observerErr error
	if observed != nil {
		observerErr = <-observed
		if observerErr != nil {
			cancel(observerErr)
		}
	}
	if copyErr != nil {
		cancel(copyErr)
	}
	closeCodecErr := encodedWriter.Close()
	if closeCodecErr != nil {
		cancel(closeCodecErr)
	}
	closeEncryptionErr := encryptionWriter.Close()
	if closeEncryptionErr != nil {
		cancel(closeEncryptionErr)
	}
	_ = storageWriter.CloseWithError(errors.Join(copyErr, closeCodecErr, closeEncryptionErr))
	waitErr := command.Wait()
	storeOutcome := <-stored

	operationErr := errors.Join(storeOutcome.err, copyErr, observerErr, closeCodecErr, closeEncryptionErr)
	if waitErr != nil {
		commandFailure := ErrCommandFailed
		// Preserve the first cancellation cause so upload failures are not
		// mistaken for independent database failures after the command is killed.
		if errors.Is(context.Cause(runCtx), ErrStorageFailed) {
			commandFailure = errors.Join(commandFailure, ErrCommandCanceled)
		}
		message := strings.TrimSpace(stderr.String())
		if message == "" {
			operationErr = errors.Join(operationErr, fmt.Errorf("%w: %v", commandFailure, waitErr))
		} else {
			failure := fmt.Errorf("%w: %v: %s", commandFailure, waitErr, message)
			operationErr = errors.Join(operationErr, diskfull.Explain(failure, message))
		}
	}
	if operationErr != nil {
		cleanupCtx := context.WithoutCancel(ctx)
		_ = input.Store.Delete(cleanupCtx, input.ObjectKey)
		return BackupResult{}, operationErr
	}

	return BackupResult{
		RawBytes:    rawBytes,
		StoredBytes: storeOutcome.result.Size,
		SHA256:      storeOutcome.result.SHA256,
		Objects:     storeOutcome.result.Parts,
		Stderr:      stderr.String(),
	}, nil
}

type boundedBuffer struct {
	buffer      bytes.Buffer
	tail        []byte
	remaining   int
	tailLimit   int
	initialized bool
}

func (b *boundedBuffer) Write(data []byte) (int, error) {
	originalLength := len(data)
	if !b.initialized {
		b.initialized = true
		b.tailLimit = b.remaining / 2
		b.remaining -= b.tailLimit
	}
	if b.remaining > 0 {
		writeLength := min(len(data), b.remaining)
		_, _ = b.buffer.Write(data[:writeLength])
		b.remaining -= writeLength
		data = data[writeLength:]
	}
	if len(data) > 0 && b.tailLimit > 0 {
		b.tail = append(b.tail, data...)
		if len(b.tail) > b.tailLimit {
			b.tail = append([]byte(nil), b.tail[len(b.tail)-b.tailLimit:]...)
		}
	}
	return originalLength, nil
}

func (b *boundedBuffer) String() string {
	return b.buffer.String() + string(b.tail)
}
