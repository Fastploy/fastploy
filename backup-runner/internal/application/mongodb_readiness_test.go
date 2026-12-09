// SPDX-License-Identifier: Apache-2.0

package application

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/fastploy/fastploy/backup-runner/internal/run"
)

var mongoTestRestore = readinessProbe(run.ActionVerify, run.EngineMongoDB, "app", "db")

func mongoAnswer(document []byte) []byte {
	message := binary.LittleEndian.AppendUint32(nil, uint32(16+5+len(document)))
	message = binary.LittleEndian.AppendUint32(message, 2)
	message = binary.LittleEndian.AppendUint32(message, 1)
	message = binary.LittleEndian.AppendUint32(message, mongoOpMsg)
	message = append(message, 0, 0, 0, 0, 0)
	return append(message, document...)
}

var (
	mongoSetupAnswer        = bsonDocument("databases", bsonEmbedded(bsonDocument()), "ok", 1.0)
	mongoUnauthorizedAnswer = bsonDocument("ok", 0.0, "errmsg", "command listDatabases requires authentication", "code", int32(13), "codeName", "Unauthorized")
)

// startFakeMongoDB answers each command a session sends with the document answer(n, command) returns, n counting
// sessions from 1, and closes the session when it returns nil.
func startFakeMongoDB(t *testing.T, answer func(session int64, command []byte) []byte) (port int, sessions *atomic.Int64) {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = listener.Close() })
	sessions = &atomic.Int64{}
	go func() {
		for {
			connection, acceptErr := listener.Accept()
			if acceptErr != nil {
				return
			}
			go func(connection net.Conn, session int64) {
				defer connection.Close()
				for {
					header := make([]byte, 16)
					if _, readErr := io.ReadFull(connection, header); readErr != nil {
						return
					}
					request := make([]byte, binary.LittleEndian.Uint32(header)-16)
					if _, readErr := io.ReadFull(connection, request); readErr != nil {
						return
					}
					if binary.LittleEndian.Uint32(header[12:]) != mongoOpMsg || len(request) < 5 || request[4] != 0 {
						return
					}
					document := answer(session, request[5:])
					if document == nil {
						return
					}
					if _, writeErr := connection.Write(mongoAnswer(document)); writeErr != nil {
						return
					}
				}
			}(connection, sessions.Add(1))
		}
	}()
	return listener.Addr().(*net.TCPAddr).Port, sessions
}

// answerListDatabases answers a listDatabases command with the document answer(n) returns.
func answerListDatabases(answer func(session int64) []byte) func(int64, []byte) []byte {
	return func(session int64, command []byte) []byte {
		if !bytes.Contains(command, []byte("listDatabases\x00")) {
			return nil
		}
		return answer(session)
	}
}

// The MongoDB image first runs a setup server on the same port, without authentication, to create the root user, then
// stops it and starts the server the Test restore uses: a session the setup server takes fails its authentication.
func TestMongoDBTestRestoreWaitsUntilTheDatabaseDemandsAuthentication(t *testing.T) {
	port, sessions := startFakeMongoDB(t, answerListDatabases(func(session int64) []byte {
		if session < 3 {
			return mongoSetupAnswer
		}
		return mongoUnauthorizedAnswer
	}))
	if err := waitForDatabase(context.Background(), "127.0.0.1", port, mongoTestRestore, 5*time.Second, 10*time.Millisecond); err != nil {
		t.Fatal(err)
	}
	if got := sessions.Load(); got != 3 {
		t.Fatalf("sessions = %d, want 3: ready only once listDatabases is refused as Unauthorized", got)
	}
}

func TestMongoDBTestRestoreReportsADatabaseStillInSetup(t *testing.T) {
	port, _ := startFakeMongoDB(t, answerListDatabases(func(int64) []byte { return mongoSetupAnswer }))
	err := waitForDatabase(context.Background(), "127.0.0.1", port, mongoTestRestore, time.Second, 100*time.Millisecond)
	if !errors.Is(err, context.DeadlineExceeded) || !strings.Contains(err.Error(), "answers without authentication") {
		t.Fatalf("error = %v, want a timeout naming the unauthenticated setup server", err)
	}
}

func TestMongoDBTestRestoreReportsAnotherCommandError(t *testing.T) {
	port, _ := startFakeMongoDB(t, answerListDatabases(func(int64) []byte {
		return bsonDocument("ok", 0.0, "errmsg", "not primary", "code", int32(10107))
	}))
	err := waitForDatabase(context.Background(), "127.0.0.1", port, mongoTestRestore, time.Second, 100*time.Millisecond)
	if err == nil || !strings.Contains(err.Error(), "listDatabases failed: not primary (10107)") {
		t.Fatalf("error = %v, want the command's error", err)
	}
}
