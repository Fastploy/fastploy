// SPDX-License-Identifier: Apache-2.0

package pipeline

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strings"
	"syscall"

	"github.com/google/uuid"

	"github.com/fastploy/fastploy/backup-runner/internal/blob"
	"github.com/fastploy/fastploy/backup-runner/internal/cryptostream"
	"github.com/fastploy/fastploy/backup-runner/internal/diskfull"
)

type RestoreInput struct {
	ArtifactID  uuid.UUID
	Codec       Codec
	Command     Command
	ObjectKey   string
	RecoveryKey string
	Store       *blob.Store
	// Inspect, when set, reads the start of the Backup before Prepare runs, and answers the whole Backup.
	Inspect func(io.Reader) (io.Reader, error)
	// Prepare, when set, runs once the Backup opened and before the restore command starts: a restore empties the
	// database there, so a Backup that is gone or damaged leaves the database as it was.
	Prepare func(context.Context) error
}

func Restore(ctx context.Context, input RestoreInput) error {
	if input.ArtifactID == uuid.Nil {
		return errors.New("artifact ID is required")
	}
	if input.Command.Binary == "" {
		return errors.New("restore command is required")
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
	contents := io.Reader(decoded)
	if input.Inspect != nil {
		if contents, err = input.Inspect(decoded); err != nil {
			return fmt.Errorf("read backup: %w", err)
		}
	}
	if input.Prepare != nil {
		if err := input.Prepare(ctx); err != nil {
			return err
		}
	}

	command := exec.CommandContext(ctx, input.Command.Binary, input.Command.Args...)
	command.Env = append(os.Environ(), input.Command.Env...)
	command.Dir = input.Command.Dir
	stderr := &boundedBuffer{remaining: maxCapturedStderr}
	command.Stderr = stderr
	stdin, err := command.StdinPipe()
	if err != nil {
		return fmt.Errorf("open restore command stdin: %w", err)
	}
	if err := command.Start(); err != nil {
		_ = stdin.Close()
		return fmt.Errorf("start restore command: %w", err)
	}

	_, copyErr := io.Copy(stdin, contents)
	closeErr := stdin.Close()
	waitErr := command.Wait()
	// A command that gives up closes its input, so the write that fails then only follows its failure.
	if copyErr != nil && (waitErr == nil || !errors.Is(copyErr, syscall.EPIPE)) {
		return fmt.Errorf("stream backup into restore command: %w", copyErr)
	}
	if waitErr != nil {
		return commandError(waitErr, stderr.String())
	}
	if closeErr != nil {
		return fmt.Errorf("close restore command stdin: %w", closeErr)
	}
	if _, err := io.Copy(io.Discard, decrypted); err != nil {
		return fmt.Errorf("authenticate backup completion: %w", err)
	}
	return nil
}

// commandError is a database tool's failure with what it wrote to stderr, which tells when its database's disk was full.
func commandError(err error, stderr string) error {
	message := strings.TrimSpace(stderr)
	if message == "" {
		return fmt.Errorf("%w: %v", ErrCommandFailed, err)
	}
	return diskfull.Explain(fmt.Errorf("%w: %v: %s", ErrCommandFailed, err, message), message)
}
