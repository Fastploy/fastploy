// SPDX-License-Identifier: Apache-2.0

package main

import (
	"errors"
	"strings"
	"testing"

	"github.com/fastploy/fastploy/backup-runner/internal/run"
)

func TestSanitizedErrorRemovesEveryCredential(t *testing.T) {
	spec := run.Spec{
		RecoveryKey: "recovery-secret",
		Database:    run.Database{Password: "database-secret"},
		Storage:     run.Storage{AccessKey: "access-secret", SecretKey: "storage-secret", SessionToken: "session-secret"},
		Physical: &run.Physical{ParentStorage: &run.Storage{
			AccessKey: "parent-access", SecretKey: "parent-secret", SessionToken: "parent-session",
		}},
	}
	message := sanitizedError(
		errors.New("recovery-secret database-secret access-secret storage-secret session-secret parent-access parent-secret parent-session connection refused"),
		spec,
	)

	for _, secret := range []string{
		"recovery-secret", "database-secret", "access-secret", "storage-secret", "session-secret",
		"parent-access", "parent-secret", "parent-session",
	} {
		if strings.Contains(message, secret) {
			t.Fatalf("diagnostic leaked %s", secret)
		}
	}
	if !strings.Contains(message, "connection refused") {
		t.Fatalf("diagnostic lost useful context: %s", message)
	}
}
