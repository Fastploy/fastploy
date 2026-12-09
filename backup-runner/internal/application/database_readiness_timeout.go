// SPDX-License-Identifier: Apache-2.0

package application

import (
	"time"

	"github.com/fastploy/fastploy/backup-runner/internal/run"
)

// newDatabaseReadinessTimeout bounds the wait for a database the run's task started itself.
const newDatabaseReadinessTimeout = 5 * time.Minute

// DatabaseReadinessTimeout is how long a run waits for its database to take sessions. A Test restore's database is a
// new container that first initializes its data directory, which takes minutes on a busy Server; the database a Backup
// or a restore reads or writes is already running, so a run soon says it didn't answer.
func DatabaseReadinessTimeout(action run.Action) time.Duration {
	if action == run.ActionVerify {
		return newDatabaseReadinessTimeout
	}
	return defaultDatabaseReadinessTimeout
}
