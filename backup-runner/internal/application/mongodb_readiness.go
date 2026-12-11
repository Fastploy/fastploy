// SPDX-License-Identifier: Apache-2.0

package application

import (
	"context"
	"errors"
	"fmt"
	"net"
	"time"

	"github.com/fastploy/fastploy/backup-runner/internal/run"
)

// The codes MongoDB refuses a command with while it shuts down.
const (
	mongoShutdownInProgress    = 91
	mongoInterruptedAtShutdown = 11600
)

// probeMongoDBDemandsAuthentication sends listDatabases without authenticating. The MongoDB image's setup server
// answers it, as it runs without authentication while it creates the user; the server that follows it refuses it as
// Unauthorized.
func probeMongoDBDemandsAuthentication(ctx context.Context, dialer *net.Dialer, address string, answerTimeout time.Duration) error {
	connection, err := dialer.DialContext(ctx, "tcp", address)
	if err != nil {
		return err
	}
	defer connection.Close()
	deadline := time.Now().Add(answerTimeout)
	if ctxDeadline, ok := ctx.Deadline(); ok && ctxDeadline.Before(deadline) {
		deadline = ctxDeadline
	}
	if err := connection.SetDeadline(deadline); err != nil {
		return err
	}
	if _, err := connection.Write(mongoMessage(1, bsonDocument("listDatabases", int32(1), "nameOnly", true, "$db", "admin"))); err != nil {
		return err
	}
	answer, err := readMongoAnswer(connection)
	if err != nil {
		return fmt.Errorf("listDatabases: %w", err)
	}
	ok, code, message, err := mongoCommandResult(answer)
	if err != nil {
		return fmt.Errorf("an unreadable answer to listDatabases: %w", err)
	}
	switch {
	case ok:
		return errors.New("the database answers without authentication: its setup is still running")
	case code == mongoUnauthorized:
		return nil
	default:
		return fmt.Errorf("listDatabases failed: %s (%d)", message, code)
	}
}

// probeMongoDBSize signs in and reads the database's size. A MongoDB that is crashing on a full Volume still accepts
// connections on its port, then drops them. Any other refusal is an answer: the restore reports it itself.
func probeMongoDBSize(database run.Database) databaseProbe {
	return func(ctx context.Context, _ *net.Dialer, _ string, _ time.Duration) error {
		_, err := mongoDBSize(ctx, database)
		var refused *mongoCommandError
		if errors.As(err, &refused) && refused.code != mongoShutdownInProgress && refused.code != mongoInterruptedAtShutdown {
			return nil
		}
		return err
	}
}
