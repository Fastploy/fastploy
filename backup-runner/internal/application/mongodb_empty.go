// SPDX-License-Identifier: Apache-2.0

package application

import (
	"context"
	"errors"
	"fmt"
	"net"
	"strconv"
	"time"

	"github.com/fastploy/fastploy/backup-runner/internal/engine"
	"github.com/fastploy/fastploy/backup-runner/internal/run"
)

// mongoDropTimeout bounds the session that drops a database: dropDatabase removes each collection's files, which
// takes long only on a slow disk.
const mongoDropTimeout = 10 * time.Minute

// mongoAuthenticationFailed is the code MongoDB refuses a sign-in with when the user or the password is wrong.
const mongoAuthenticationFailed = 18

// mongoIndexBuildMegabytes is the free room MongoDB 7 and newer ask for before they build an index, unless changed.
const mongoIndexBuildMegabytes = 500

// dropMongoDBDatabase drops the database a restore writes into, signed in as the restore's user, so the restore
// replaces the database: mongorestore replaces only the collections the Backup has, which would keep a collection made
// after the Backup, and keep the restored ones through an Undo restore.
func dropMongoDBDatabase(ctx context.Context, database run.Database) error {
	session, err := openMongoSession(ctx, database)
	if err != nil {
		return err
	}
	defer session.connection.Close()
	if _, err := session.command("dropDatabase", bsonDocument("dropDatabase", int32(1), "$db", database.Name)); err != nil {
		return fmt.Errorf("emptying the database before the restore failed: %w", err)
	}
	// MongoDB gives the dropped files' room back after a checkpoint, which fsync takes at once. It takes one itself
	// each minute, so a user it refuses loses only time.
	_, _ = session.command("fsync", bsonDocument("fsync", int32(1), "$db", "admin"))
	return nil
}

// mongoDBSize is what the database's files take, and the free room an index build asks for. Only MongoDB 4.4 and newer
// answer the files' total.
func mongoDBSize(ctx context.Context, database run.Database) (engine.Size, error) {
	session, err := openMongoSession(ctx, database)
	if err != nil {
		return engine.Size{}, err
	}
	defer session.connection.Close()
	answer, err := session.command("dbStats", bsonDocument("dbStats", int32(1), "$db", database.Name))
	if err != nil {
		return engine.Size{}, err
	}
	fields := map[string]float64{}
	if err := bsonFields(answer, func(kind byte, name string, value []byte) {
		fields[name] = bsonNumber(kind, value)
	}); err != nil {
		return engine.Size{}, fmt.Errorf("an unreadable answer to dbStats: %w", err)
	}
	return engine.Size{
		DataBytes: int64(max(fields["totalSize"], fields["storageSize"]+fields["indexSize"])),
		Log:       mongoIndexBuildRoom(session),
	}, nil
}

// mongoIndexBuildRoom is the free room the server asks for before it builds an index: none when it is too old to know
// the setting, and the default when the user may not read it.
func mongoIndexBuildRoom(session *mongoSession) int64 {
	const setting = "indexBuildMinAvailableDiskSpaceMB"
	answer, err := session.command("getParameter", bsonDocument("getParameter", int32(1), setting, int32(1), "$db", "admin"))
	megabytes := 0.0
	if err == nil {
		err = bsonFields(answer, func(kind byte, name string, value []byte) {
			if name == setting {
				megabytes = bsonNumber(kind, value)
			}
		})
	}
	var refused *mongoCommandError
	if errors.As(err, &refused) && refused.code == mongoUnauthorized {
		megabytes = mongoIndexBuildMegabytes
	}
	return int64(megabytes) << 20
}

// openMongoSession signs in to the database as the run's user. The runner's image carries no MongoDB shell, so the
// runner speaks the wire protocol itself.
func openMongoSession(ctx context.Context, database run.Database) (*mongoSession, error) {
	authSource := database.AuthSource
	if authSource == "" {
		authSource = database.Name
	}
	var dialer net.Dialer
	connection, err := dialer.DialContext(ctx, "tcp", net.JoinHostPort(database.Host, strconv.Itoa(database.Port)))
	if err != nil {
		return nil, fmt.Errorf("connect to MongoDB: %w", err)
	}
	deadline := time.Now().Add(mongoDropTimeout)
	if ctxDeadline, ok := ctx.Deadline(); ok && ctxDeadline.Before(deadline) {
		deadline = ctxDeadline
	}
	session := &mongoSession{connection: connection}
	if err := errors.Join(
		connection.SetDeadline(deadline), session.authenticate(database.Username, database.Password, authSource),
	); err != nil {
		_ = connection.Close()
		return nil, fmt.Errorf("sign in to MongoDB: %w", err)
	}
	return session, nil
}

// mongoSession sends commands over one connection, one at a time.
type mongoSession struct {
	connection net.Conn
	requestID  uint32
}

// command sends the command and returns its answer, or the server's refusal as an error.
func (s *mongoSession) command(name string, document []byte) ([]byte, error) {
	s.requestID++
	if _, err := s.connection.Write(mongoMessage(s.requestID, document)); err != nil {
		return nil, fmt.Errorf("send %s: %w", name, err)
	}
	answer, err := readMongoAnswer(s.connection)
	if err != nil {
		return nil, fmt.Errorf("%s: %w", name, err)
	}
	ok, code, message, err := mongoCommandResult(answer)
	if err != nil {
		return nil, fmt.Errorf("an unreadable answer to %s: %w", name, err)
	}
	if !ok {
		return nil, &mongoCommandError{name: name, code: code, message: message}
	}
	return answer, nil
}

// authenticate signs the session in with SCRAM-SHA-256, the mechanism MongoDB 4.0 and newer give a user by default.
// The server's last message proves that it holds the password too.
func (s *mongoSession) authenticate(username, password, authSource string) error {
	scram, err := newSCRAMSHA256(username, password)
	if err != nil {
		return err
	}
	answer, err := s.command("saslStart", bsonDocument(
		"saslStart", int32(1), "mechanism", "SCRAM-SHA-256", "payload", []byte(scram.clientFirst()),
		"autoAuthorize", int32(1), "options", bsonEmbedded(bsonDocument("skipEmptyExchange", true)), "$db", authSource,
	))
	if err != nil {
		return err
	}
	conversation, err := readSASLAnswer(answer)
	if err != nil {
		return err
	}
	if conversation.done {
		return errors.New("the server ended the exchange before the runner sent its proof")
	}
	clientFinal, err := scram.clientFinal(string(conversation.payload))
	if err != nil {
		return err
	}
	answer, err = s.command("saslContinue", bsonDocument(
		"saslContinue", int32(1), "conversationId", conversation.id, "payload", []byte(clientFinal), "$db", authSource,
	))
	if err != nil {
		return err
	}
	if conversation, err = readSASLAnswer(answer); err != nil {
		return err
	}
	if err := scram.verifyServerFinal(string(conversation.payload)); err != nil {
		return err
	}
	// A server older than 4.4 ignores skipEmptyExchange and waits for one empty message more.
	for !conversation.done {
		answer, err = s.command("saslContinue", bsonDocument(
			"saslContinue", int32(1), "conversationId", conversation.id, "payload", []byte{}, "$db", authSource,
		))
		if err != nil {
			return err
		}
		if conversation, err = readSASLAnswer(answer); err != nil {
			return err
		}
		if len(conversation.payload) > 0 {
			return errors.New("the server went on with the exchange after its signature")
		}
	}
	return nil
}

// saslAnswer is a saslStart or saslContinue answer.
type saslAnswer struct {
	id      int32
	done    bool
	payload []byte
}

func readSASLAnswer(document []byte) (saslAnswer, error) {
	var answer saslAnswer
	hasID := false
	err := bsonFields(document, func(kind byte, name string, value []byte) {
		switch name {
		case "conversationId":
			answer.id, hasID = int32(bsonNumber(kind, value)), true
		case "done":
			answer.done = bsonNumber(kind, value) == 1
		case "payload":
			answer.payload = bsonBinary(kind, value)
		}
	})
	if err != nil {
		return saslAnswer{}, fmt.Errorf("an unreadable SASL answer: %w", err)
	}
	if !hasID {
		return saslAnswer{}, errors.New("a SASL answer without a conversation")
	}
	return answer, nil
}

// mongoCommandError is a command MongoDB refused.
type mongoCommandError struct {
	name    string
	code    int64
	message string
}

func (e *mongoCommandError) Error() string {
	if e.code == mongoAuthenticationFailed {
		return fmt.Sprintf("%s: the user or the password is wrong: %s (%d)", e.name, e.message, e.code)
	}
	return fmt.Sprintf("%s failed: %s (%d)", e.name, e.message, e.code)
}
