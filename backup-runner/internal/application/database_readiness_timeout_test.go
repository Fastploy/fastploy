// SPDX-License-Identifier: Apache-2.0

package application

import (
	"testing"
	"time"

	"github.com/fastploy/fastploy/backup-runner/internal/run"
)

// A Test restore's database is a new container that initializes its data directory before it listens, which on a busy
// Server took longer than the wait for a running database (drill 11: initdb's sync alone took 24 s).
func TestATestRestoreWaitsMinutesForItsNewDatabase(t *testing.T) {
	if got := DatabaseReadinessTimeout(run.ActionVerify); got < 5*time.Minute {
		t.Fatalf("a Test restore waits %s for its new database, want at least 5m", got)
	}
	for _, action := range []run.Action{run.ActionBackup, run.ActionRestore} {
		if got := DatabaseReadinessTimeout(action); got != defaultDatabaseReadinessTimeout {
			t.Fatalf("%s waits %s for the running database, want %s", action, got, defaultDatabaseReadinessTimeout)
		}
	}
}
