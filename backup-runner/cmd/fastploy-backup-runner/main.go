// SPDX-License-Identifier: Apache-2.0

package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"strings"
	"syscall"

	"github.com/fastploy/fastploy/backup-runner/internal/application"
	"github.com/fastploy/fastploy/backup-runner/internal/blob"
	"github.com/fastploy/fastploy/backup-runner/internal/physicalpostgres"
	"github.com/fastploy/fastploy/backup-runner/internal/run"
	"github.com/fastploy/fastploy/backup-runner/internal/s3backend"
)

func main() {
	if err := execute(); err != nil {
		failure := struct {
			Version         int                   `json:"version"`
			Status          string                `json:"status"`
			ErrorCode       application.ErrorCode `json:"errorCode"`
			DatabaseEmptied bool                  `json:"databaseEmptied,omitempty"`
			ShortBytes      int64                 `json:"shortBytes,omitempty"`
		}{Version: application.ResultVersion, Status: "FAILED", ErrorCode: application.ErrorInternal}
		var executionErr *application.ExecutionError
		if errors.As(err, &executionErr) {
			failure.ErrorCode, failure.DatabaseEmptied = executionErr.Code, executionErr.Emptied
			failure.ShortBytes = executionErr.ShortBytes
		}
		_ = json.NewEncoder(os.Stderr).Encode(failure)
		os.Exit(1)
	}
}

func execute() error {
	var specPath string
	var toolRoot string
	var tempRoot string
	flag.StringVar(&specPath, "spec", "/run/fastploy/spec.json", "path to immutable backup run spec")
	flag.StringVar(&toolRoot, "tools", "/opt/fastploy/tools", "database client tool root")
	flag.StringVar(&tempRoot, "temp", "/tmp", "ephemeral credential directory root")
	flag.Parse()

	spec, err := run.Load(specPath)
	if err != nil {
		return &application.ExecutionError{Code: application.ErrorInvalidRunSpec}
	}
	executor := application.Executor{
		ToolRoot: toolRoot, TempRoot: tempRoot, WALBackend: walBackend,
		DatabaseReadinessTimeout: application.DatabaseReadinessTimeout(spec.Action),
	}
	if spec.Action != run.ActionWALStream {
		if executor.Backend, err = backendOf(spec.Storage); err != nil {
			return fmt.Errorf("initialize storage: %w", err)
		}
	}
	if spec.Physical != nil && spec.Physical.ParentStorage != nil {
		if executor.ParentBackend, err = backendOf(*spec.Physical.ParentStorage); err != nil {
			return fmt.Errorf("initialize the parent's storage: %w", err)
		}
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	result, err := executor.Execute(ctx, spec)
	if err != nil {
		fmt.Fprintf(os.Stderr, "backup runner error: %s\n", sanitizedError(err, spec))
		return err
	}
	return json.NewEncoder(os.Stdout).Encode(result)
}

// backendOf is the storage a credential of the spec signs for.
func backendOf(storage run.Storage) (blob.Backend, error) {
	return s3backend.New(s3backend.Config{
		Endpoint: storage.Endpoint, Region: storage.Region, Bucket: storage.Bucket,
		AccessKey: storage.AccessKey, SecretKey: storage.SecretKey, SessionToken: storage.SessionToken,
		UsePathStyle: storage.UsePathStyle, StorageClass: storage.StorageClass,
	})
}

// walBackend is the storage a WAL stream's credential, read from its file, signs for.
func walBackend(credential physicalpostgres.WALCredential) (blob.Backend, error) {
	return s3backend.New(s3backend.Config{
		Endpoint: credential.Endpoint, Region: credential.Region, Bucket: credential.Bucket,
		AccessKey: credential.AccessKeyID, SecretKey: credential.SecretAccessKey, SessionToken: credential.SessionToken,
		UsePathStyle: credential.PathStyle,
	})
}

func sanitizedError(err error, spec run.Spec) string {
	message := err.Error()
	if cause := errors.Unwrap(err); cause != nil {
		message += ": " + cause.Error()
	}
	secrets := []string{
		spec.RecoveryKey,
		spec.Database.Password,
		spec.Storage.AccessKey,
		spec.Storage.SecretKey,
		spec.Storage.SessionToken,
	}
	if spec.Physical != nil && spec.Physical.ParentStorage != nil {
		parent := spec.Physical.ParentStorage
		secrets = append(secrets, parent.AccessKey, parent.SecretKey, parent.SessionToken)
	}
	for _, secret := range secrets {
		if secret != "" {
			message = strings.ReplaceAll(message, secret, "[redacted]")
		}
	}
	return message
}
