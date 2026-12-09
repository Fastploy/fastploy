// SPDX-License-Identifier: Apache-2.0

package application

import (
	"bufio"
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"strconv"
	"time"

	"github.com/fastploy/fastploy/backup-runner/internal/run"
)

const (
	defaultDatabaseReadinessTimeout = 30 * time.Second
	defaultDatabaseReadinessRetry   = 500 * time.Millisecond
	// cannotConnectNow is the SQLSTATE PostgreSQL answers with while it starts, recovers or shuts down.
	cannotConnectNow = "57P03"
)

// databaseProbe tries the database once: nil when it takes sessions.
type databaseProbe func(ctx context.Context, dialer *net.Dialer, address string, answerTimeout time.Duration) error

// readinessProbe chooses how to tell that the database takes sessions. PostgreSQL is probed the way pg_isready does:
// its port can accept a TCP connection while the server still answers every session with "the database system is
// starting up". A Test restore's throwaway MongoDB first runs the image's setup server on the same port, without
// authentication, to create its user, so it is ready once it demands authentication. Another database is ready once
// its port accepts a connection: MongoDB closes a session that opens with PostgreSQL's startup message.
func readinessProbe(action run.Action, engine run.Engine, user, database string) databaseProbe {
	switch {
	case engine == run.EnginePostgreSQL:
		return func(ctx context.Context, dialer *net.Dialer, address string, answerTimeout time.Duration) error {
			return probeDatabase(ctx, dialer, address, user, database, answerTimeout)
		}
	case engine == run.EngineMongoDB && action == run.ActionVerify:
		return probeMongoDBDemandsAuthentication
	default:
		return probePort
	}
}

// waitForDatabase waits until the probe finds the database taking sessions.
func waitForDatabase(ctx context.Context, host string, port int, probe databaseProbe, timeout, retry time.Duration) error {
	if timeout <= 0 {
		timeout = defaultDatabaseReadinessTimeout
	}
	if retry <= 0 {
		retry = defaultDatabaseReadinessRetry
	}

	readyCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	address := net.JoinHostPort(host, strconv.Itoa(port))
	// One attempt may take a second to connect and a second to be answered; the readiness timeout bounds them all.
	attempt := max(retry, time.Second)
	dialer := net.Dialer{Timeout: attempt}
	var lastErr error

	for {
		err := probe(readyCtx, &dialer, address, attempt)
		if err == nil {
			return nil
		}
		// An attempt the deadline cut short says less than the one before it.
		if lastErr == nil || readyCtx.Err() == nil {
			lastErr = err
		}

		timer := time.NewTimer(retry)
		select {
		case <-readyCtx.Done():
			timer.Stop()
			return fmt.Errorf("database at %s was not ready before timeout; last error: %v: %w", address, lastErr, readyCtx.Err())
		case <-timer.C:
		}
	}
}

func probePort(ctx context.Context, dialer *net.Dialer, address string, _ time.Duration) error {
	connection, err := dialer.DialContext(ctx, "tcp", address)
	if err != nil {
		return err
	}
	return connection.Close()
}

// probeDatabase opens a session without authenticating. Any answer but "cannot connect now" means the server takes
// sessions: an authentication request, or an error such as a refused user or a required TLS connection.
func probeDatabase(ctx context.Context, dialer *net.Dialer, address, user, database string, answerTimeout time.Duration) error {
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
	if _, err := connection.Write(startupMessage(user, database)); err != nil {
		return err
	}
	reader := bufio.NewReader(connection)
	kind, err := reader.ReadByte()
	if err != nil {
		return fmt.Errorf("no answer to a new session: %w", err)
	}
	if kind != 'E' {
		return nil
	}
	var length int32
	if err := binary.Read(reader, binary.BigEndian, &length); err != nil || length < 4 || length > 1<<16 {
		return errors.New("an unreadable error answer to a new session")
	}
	body := make([]byte, length-4)
	if _, err := io.ReadFull(reader, body); err != nil {
		return fmt.Errorf("an unreadable error answer to a new session: %w", err)
	}
	code, message := errorFields(body)
	if code == cannotConnectNow {
		return fmt.Errorf("%s (%s)", message, code)
	}
	return nil
}

func startupMessage(user, database string) []byte {
	var body bytes.Buffer
	_ = binary.Write(&body, binary.BigEndian, int32(3<<16))
	for _, field := range []string{"user", user, "database", database} {
		body.WriteString(field)
		body.WriteByte(0)
	}
	body.WriteByte(0)
	message := make([]byte, 4, 4+body.Len())
	binary.BigEndian.PutUint32(message, uint32(4+body.Len()))
	return append(message, body.Bytes()...)
}

func errorFields(body []byte) (code, message string) {
	for _, field := range bytes.Split(body, []byte{0}) {
		if len(field) < 2 {
			continue
		}
		switch field[0] {
		case 'C':
			code = string(field[1:])
		case 'M':
			message = string(field[1:])
		}
	}
	return code, message
}
