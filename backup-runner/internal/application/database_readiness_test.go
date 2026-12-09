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

// authenticationOK is the answer of a server that takes the session.
var authenticationOK = []byte{'R', 0, 0, 0, 8, 0, 0, 0, 0}

func errorResponse(code, message string) []byte {
	var body bytes.Buffer
	body.WriteString("SFATAL\x00C" + code + "\x00M" + message + "\x00\x00")
	answer := []byte{'E', 0, 0, 0, 0}
	binary.BigEndian.PutUint32(answer[1:], uint32(4+body.Len()))
	return append(answer, body.Bytes()...)
}

// startFakePostgres reads each session's startup message and answers it with answer(n), n counting sessions from 1.
// A nil answer closes the session unanswered, like a port that accepts TCP and nothing else.
func startFakePostgres(t *testing.T, answer func(session int64) []byte) (port int, sessions *atomic.Int64) {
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
				var length int32
				if binary.Read(connection, binary.BigEndian, &length) != nil || length < 8 {
					return
				}
				startup := make([]byte, length-4)
				if _, readErr := io.ReadFull(connection, startup); readErr != nil {
					return
				}
				if binary.BigEndian.Uint32(startup) != 3<<16 || !bytes.Contains(startup, []byte("user\x00")) || !bytes.Contains(startup, []byte("database\x00")) {
					return
				}
				if reply := answer(sessions.Add(1)); reply != nil {
					_, _ = connection.Write(reply)
				}
			}(connection)
		}
	}()
	return listener.Addr().(*net.TCPAddr).Port, sessions
}

func TestWaitForDatabaseWaitsWhileTheServerIsStartingUp(t *testing.T) {
	port, sessions := startFakePostgres(t, func(session int64) []byte {
		if session < 3 {
			return errorResponse(cannotConnectNow, "the database system is starting up")
		}
		return authenticationOK
	})
	if err := waitForDatabase(context.Background(), "127.0.0.1", port, run.EnginePostgreSQL, "app", "db", 5*time.Second, 10*time.Millisecond); err != nil {
		t.Fatal(err)
	}
	if got := sessions.Load(); got != 3 {
		t.Fatalf("sessions = %d, want 3: ready only once the server stopped answering 57P03", got)
	}
}

func TestWaitForDatabaseTreatsAnyOtherErrorAsReady(t *testing.T) {
	port, _ := startFakePostgres(t, func(int64) []byte {
		return errorResponse("28P01", `password authentication failed for user "app"`)
	})
	if err := waitForDatabase(context.Background(), "127.0.0.1", port, run.EnginePostgreSQL, "app", "db", 5*time.Second, 10*time.Millisecond); err != nil {
		t.Fatal(err)
	}
}

func TestWaitForDatabaseIsNotReadyOnAPortThatOnlyAcceptsTCP(t *testing.T) {
	port, sessions := startFakePostgres(t, func(int64) []byte { return nil })
	err := waitForDatabase(context.Background(), "127.0.0.1", port, run.EnginePostgreSQL, "app", "db", 2*time.Second, 100*time.Millisecond)
	if !errors.Is(err, context.DeadlineExceeded) || !strings.Contains(err.Error(), "no answer to a new session") {
		t.Fatalf("error = %v, want a timeout after unanswered sessions", err)
	}
	if sessions.Load() < 2 {
		t.Fatalf("sessions = %d, want retries", sessions.Load())
	}
}

func TestWaitForDatabaseReportsTheStartingUpError(t *testing.T) {
	port, _ := startFakePostgres(t, func(int64) []byte {
		return errorResponse(cannotConnectNow, "the database system is starting up")
	})
	err := waitForDatabase(context.Background(), "127.0.0.1", port, run.EnginePostgreSQL, "app", "db", 2*time.Second, 100*time.Millisecond)
	if !errors.Is(err, context.DeadlineExceeded) || !strings.Contains(err.Error(), "the database system is starting up (57P03)") {
		t.Fatalf("error = %v, want the 57P03 message", err)
	}
}

func TestWaitForDatabaseStopsWhenContextIsCancelled(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	err := waitForDatabase(ctx, "127.0.0.1", 1, run.EnginePostgreSQL, "app", "db", time.Second, 10*time.Millisecond)
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("error = %v, want context cancellation", err)
	}
}

// MongoDB closes a session that opens with anything but its own messages, as it does PostgreSQL's startup message: a
// database other than PostgreSQL is ready once its port accepts a connection.
func TestWaitForDatabaseOfAnotherEngineNeedsOnlyItsPort(t *testing.T) {
	port, sessions := startFakePostgres(t, func(int64) []byte { return nil })
	for _, engine := range []run.Engine{run.EngineMongoDB, run.EngineMySQL, run.EngineMariaDB, run.EngineClickHouse} {
		if err := waitForDatabase(context.Background(), "127.0.0.1", port, engine, "app", "db", 2*time.Second, 100*time.Millisecond); err != nil {
			t.Fatalf("%s: %v, want ready once the port accepts", engine, err)
		}
	}
	if sessions.Load() != 0 {
		t.Fatalf("sessions = %d, want no PostgreSQL startup message sent", sessions.Load())
	}
}
