// SPDX-License-Identifier: Apache-2.0

package application

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"io"
	"math"
	"net"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/fastploy/fastploy/backup-runner/internal/run"
)

var mongoTestRestore = readinessProbe(run.ActionVerify, run.EngineMongoDB, "app", "db")

// bsonDocument encodes fields of type double (float64), int32, string and an empty array (nil).
func bsonDocument(fields ...any) []byte {
	var body bytes.Buffer
	for index := 0; index < len(fields); index += 2 {
		name := fields[index].(string) + "\x00"
		switch value := fields[index+1].(type) {
		case float64:
			body.WriteByte(0x01)
			body.WriteString(name)
			_ = binary.Write(&body, binary.LittleEndian, math.Float64bits(value))
		case int32:
			body.WriteByte(0x10)
			body.WriteString(name)
			_ = binary.Write(&body, binary.LittleEndian, value)
		case string:
			body.WriteByte(0x02)
			body.WriteString(name)
			_ = binary.Write(&body, binary.LittleEndian, int32(len(value)+1))
			body.WriteString(value + "\x00")
		case nil:
			body.WriteByte(0x04)
			body.WriteString(name)
			body.Write([]byte{5, 0, 0, 0, 0})
		}
	}
	body.WriteByte(0)
	return append(binary.LittleEndian.AppendUint32(nil, uint32(4+body.Len())), body.Bytes()...)
}

func mongoAnswer(document []byte) []byte {
	message := binary.LittleEndian.AppendUint32(nil, uint32(16+5+len(document)))
	message = binary.LittleEndian.AppendUint32(message, 2)
	message = binary.LittleEndian.AppendUint32(message, 1)
	message = binary.LittleEndian.AppendUint32(message, mongoOpMsg)
	message = append(message, 0, 0, 0, 0, 0)
	return append(message, document...)
}

var (
	mongoSetupAnswer        = bsonDocument("databases", nil, "ok", 1.0)
	mongoUnauthorizedAnswer = bsonDocument("ok", 0.0, "errmsg", "command listDatabases requires authentication", "code", int32(13), "codeName", "Unauthorized")
)

// startFakeMongoDB reads each session's listDatabases and answers it with the document answer(n) returns, n counting
// sessions from 1.
func startFakeMongoDB(t *testing.T, answer func(session int64) []byte) (port int, sessions *atomic.Int64) {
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
			go func(connection net.Conn) {
				defer connection.Close()
				header := make([]byte, 16)
				if _, readErr := io.ReadFull(connection, header); readErr != nil {
					return
				}
				request := make([]byte, binary.LittleEndian.Uint32(header)-16)
				if _, readErr := io.ReadFull(connection, request); readErr != nil {
					return
				}
				if binary.LittleEndian.Uint32(header[12:]) != mongoOpMsg || !bytes.Contains(request, []byte("listDatabases\x00")) {
					return
				}
				_, _ = connection.Write(mongoAnswer(answer(sessions.Add(1))))
			}(connection)
		}
	}()
	return listener.Addr().(*net.TCPAddr).Port, sessions
}

// The MongoDB image first runs a setup server on the same port, without authentication, to create the root user, then
// stops it and starts the server the Test restore uses: a session the setup server takes fails its authentication.
func TestMongoDBTestRestoreWaitsUntilTheDatabaseDemandsAuthentication(t *testing.T) {
	port, sessions := startFakeMongoDB(t, func(session int64) []byte {
		if session < 3 {
			return mongoSetupAnswer
		}
		return mongoUnauthorizedAnswer
	})
	if err := waitForDatabase(context.Background(), "127.0.0.1", port, mongoTestRestore, 5*time.Second, 10*time.Millisecond); err != nil {
		t.Fatal(err)
	}
	if got := sessions.Load(); got != 3 {
		t.Fatalf("sessions = %d, want 3: ready only once listDatabases is refused as Unauthorized", got)
	}
}

func TestMongoDBTestRestoreReportsADatabaseStillInSetup(t *testing.T) {
	port, _ := startFakeMongoDB(t, func(int64) []byte { return mongoSetupAnswer })
	err := waitForDatabase(context.Background(), "127.0.0.1", port, mongoTestRestore, time.Second, 100*time.Millisecond)
	if !errors.Is(err, context.DeadlineExceeded) || !strings.Contains(err.Error(), "answers without authentication") {
		t.Fatalf("error = %v, want a timeout naming the unauthenticated setup server", err)
	}
}

func TestMongoDBTestRestoreReportsAnotherCommandError(t *testing.T) {
	port, _ := startFakeMongoDB(t, func(int64) []byte {
		return bsonDocument("ok", 0.0, "errmsg", "not primary", "code", int32(10107))
	})
	err := waitForDatabase(context.Background(), "127.0.0.1", port, mongoTestRestore, time.Second, 100*time.Millisecond)
	if err == nil || !strings.Contains(err.Error(), "listDatabases failed: not primary (10107)") {
		t.Fatalf("error = %v, want the command's error", err)
	}
}
