// SPDX-License-Identifier: Apache-2.0

package application

import (
	"context"
	"crypto/hmac"
	"crypto/pbkdf2"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/fastploy/fastploy/backup-runner/internal/blob/blobtest"
	"github.com/fastploy/fastploy/backup-runner/internal/run"
)

// RFC 7677, section 3.
const (
	rfc7677ClientNonce = "rOprNGfwEbeRWgbNEkqO"
	rfc7677ServerFirst = "r=rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0,s=W22ZaJ0SNY7soEsUEjb6gQ==,i=4096"
	rfc7677ClientFinal = "c=biws,r=rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0,p=dHzbZapWIk4jUhN+Ute9ytag9zjfMHgsqmmiz7AndVQ="
	rfc7677ServerFinal = "v=6rriTRBi23WpRR/wtup+mMhUZUn/dB5nLTJRsjl95G4="
)

func TestSCRAMSHA256MatchesTheRFC7677Exchange(t *testing.T) {
	scram := &scramSHA256{username: "user", password: "pencil", clientNonce: rfc7677ClientNonce}
	if got := scram.clientFirst(); got != "n,,n=user,r="+rfc7677ClientNonce {
		t.Fatalf("client-first = %q", got)
	}
	clientFinal, err := scram.clientFinal(rfc7677ServerFirst)
	if err != nil {
		t.Fatal(err)
	}
	if clientFinal != rfc7677ClientFinal {
		t.Fatalf("client-final = %q, want %q", clientFinal, rfc7677ClientFinal)
	}
	if err := scram.verifyServerFinal(rfc7677ServerFinal); err != nil {
		t.Fatal(err)
	}
}

func TestSCRAMSHA256RefusesAServerThatDoesNotKnowThePassword(t *testing.T) {
	cases := map[string]string{
		"another signature": "v=" + base64.StdEncoding.EncodeToString(make([]byte, sha256.Size)),
		"no signature":      "v=",
		"an error":          "e=invalid-proof",
	}
	for name, serverFinal := range cases {
		t.Run(name, func(t *testing.T) {
			scram := &scramSHA256{username: "user", password: "pencil", clientNonce: rfc7677ClientNonce}
			if _, err := scram.clientFinal(rfc7677ServerFirst); err != nil {
				t.Fatal(err)
			}
			if err := scram.verifyServerFinal(serverFinal); err == nil {
				t.Fatalf("server-final %q accepted", serverFinal)
			}
		})
	}
}

func TestSCRAMSHA256RefusesAWeakOrForeignServerFirstMessage(t *testing.T) {
	cases := map[string]string{
		"a nonce that does not extend the runner's": "r=another,s=W22ZaJ0SNY7soEsUEjb6gQ==,i=4096",
		"the runner's nonce alone":                  "r=" + rfc7677ClientNonce + ",s=W22ZaJ0SNY7soEsUEjb6gQ==,i=4096",
		"too few iterations":                        "r=" + rfc7677ClientNonce + "x,s=W22ZaJ0SNY7soEsUEjb6gQ==,i=1",
		"no salt":                                   "r=" + rfc7677ClientNonce + "x,i=4096",
		"a mandatory extension":                     "m=ext,r=" + rfc7677ClientNonce + "x,s=W22ZaJ0SNY7soEsUEjb6gQ==,i=4096",
	}
	for name, serverFirst := range cases {
		t.Run(name, func(t *testing.T) {
			scram := &scramSHA256{username: "user", password: "pencil", clientNonce: rfc7677ClientNonce}
			if _, err := scram.clientFinal(serverFirst); err == nil {
				t.Fatalf("server-first %q accepted", serverFirst)
			}
		})
	}
}

// RFC 4013, section 3, and the space mapping of its section 2.1.
func TestSASLprepPreparesThePasswordAsRFC4013Does(t *testing.T) {
	for password, want := range map[string]string{
		"I­X":         "IX",
		"user":        "user",
		"USER":        "USER",
		"ª":           "a",
		"Ⅸ":           "IX",
		"a b":         "a b",
		"a　b":         "a b",
		"café":       "café",
		"p@ss,word=1": "p@ss,word=1",
		"اب":          "اب",
	} {
		got, err := saslPrepPassword(password)
		if err != nil || got != want {
			t.Errorf("SASLprep(%+q) = %+q, %v; want %+q", password, got, err, want)
		}
	}
}

func TestSASLprepRefusesAProhibitedPasswordWithoutQuotingIt(t *testing.T) {
	for _, password := range []string{"bell\u0007", "ا1", "privateuse", "unassignedȡ"} {
		_, err := saslPrepPassword(password)
		if err == nil {
			t.Errorf("SASLprep(%+q) accepted", password)
			continue
		}
		if !strings.Contains(err.Error(), "the password has a character SASLprep (RFC 4013) forbids") ||
			strings.ContainsAny(err.Error(), "\u0007اȡ") || strings.Contains(err.Error(), "\\u") {
			t.Errorf("SASLprep(%+q) error = %q, want a plain error that does not quote the password", password, err)
		}
	}
}

func TestSCRAMSHA256EscapesTheUsername(t *testing.T) {
	scram := &scramSHA256{username: "a=b,c", clientNonce: "n"}
	if got := scram.clientFirst(); got != "n,,n=a=3Db=2Cc,r=n" {
		t.Fatalf("client-first = %q", got)
	}
}

// fakeSCRAMServer is a MongoDB server holding one user's SCRAM-SHA-256 credential, which records the commands it
// is sent.
type fakeSCRAMServer struct {
	password string
	// legacy answers as a server older than 4.4, which ignores skipEmptyExchange.
	legacy bool
	// forgeSignature sends a server signature that does not come from the password.
	forgeSignature bool

	mutex          sync.Mutex
	commands       []string
	clientFirst    string
	serverFirst    string
	authenticated  bool
	finalExchanged bool
}

func (s *fakeSCRAMServer) recorded() []string {
	s.mutex.Lock()
	defer s.mutex.Unlock()
	return append([]string(nil), s.commands...)
}

func (s *fakeSCRAMServer) answer(_ int64, command []byte) []byte {
	s.mutex.Lock()
	defer s.mutex.Unlock()
	var name, db string
	var payload []byte
	_ = bsonFields(command, func(kind byte, field string, value []byte) {
		if name == "" {
			name = field
		}
		switch field {
		case "$db":
			db = bsonString(kind, value)
		case "payload":
			payload = bsonBinary(kind, value)
		}
	})
	s.commands = append(s.commands, name+" "+db)
	salt := []byte("fastploy-test-salt")
	saltedPassword, _ := pbkdf2.Key(sha256.New, s.password, salt, 4096, sha256.Size)
	switch name {
	case "saslStart":
		s.authenticated, s.finalExchanged = false, false
		s.clientFirst = strings.TrimPrefix(string(payload), "n,,")
		attributes, _ := scramAttributes(s.clientFirst)
		s.serverFirst = "r=" + attributes["r"] + "server-nonce,s=" + base64.StdEncoding.EncodeToString(salt) + ",i=4096"
		return bsonDocument("conversationId", int32(1), "done", false, "payload", []byte(s.serverFirst), "ok", 1.0)
	case "saslContinue":
		if s.finalExchanged {
			return bsonDocument("conversationId", int32(1), "done", true, "payload", []byte{}, "ok", 1.0)
		}
		withoutProof, encodedProof, _ := strings.Cut(string(payload), ",p=")
		authMessage := s.clientFirst + "," + s.serverFirst + "," + withoutProof
		clientKey := testHMAC(saltedPassword, "Client Key")
		storedKey := sha256.Sum256(clientKey)
		proof, _ := base64.StdEncoding.DecodeString(encodedProof)
		signature := testHMAC(storedKey[:], authMessage)
		if len(proof) != len(signature) {
			return mongoAuthenticationFailedAnswer
		}
		for index := range proof {
			proof[index] ^= signature[index]
		}
		if sent := sha256.Sum256(proof); !hmac.Equal(sent[:], storedKey[:]) {
			return mongoAuthenticationFailedAnswer
		}
		s.authenticated, s.finalExchanged = true, true
		serverSignature := testHMAC(testHMAC(saltedPassword, "Server Key"), authMessage)
		if s.forgeSignature {
			serverSignature = testHMAC([]byte("another key"), authMessage)
		}
		serverFinal := "v=" + base64.StdEncoding.EncodeToString(serverSignature)
		return bsonDocument("conversationId", int32(1), "done", !s.legacy, "payload", []byte(serverFinal), "ok", 1.0)
	case "dropDatabase", "fsync", "dbStats":
		if !s.authenticated {
			return mongoUnauthorizedAnswer
		}
		return bsonDocument("storageSize", 4096.0, "indexSize", int32(8192), "ok", 1.0)
	}
	return nil
}

var mongoAuthenticationFailedAnswer = bsonDocument("ok", 0.0, "errmsg", "Authentication failed.", "code", int32(18), "codeName", "AuthenticationFailed")

func testHMAC(key []byte, message string) []byte {
	mac := hmac.New(sha256.New, key)
	mac.Write([]byte(message))
	return mac.Sum(nil)
}

func mongoRestoreTarget(port int, password string) run.Database {
	return run.Database{Host: "127.0.0.1", Port: port, Name: "appdata", Username: "owner", Password: password, AuthSource: "admin"}
}

func TestDropMongoDBDatabaseSignsInAndDropsTheRestoredDatabase(t *testing.T) {
	for _, legacy := range []bool{false, true} {
		server := &fakeSCRAMServer{password: "p@ss,word=1", legacy: legacy}
		port, _ := startFakeMongoDB(t, server.answer)
		if err := dropMongoDBDatabase(context.Background(), mongoRestoreTarget(port, "p@ss,word=1")); err != nil {
			t.Fatalf("legacy %v: %v", legacy, err)
		}
		want := "saslStart admin,saslContinue admin,dropDatabase appdata,fsync admin"
		if legacy {
			want = "saslStart admin,saslContinue admin,saslContinue admin,dropDatabase appdata,fsync admin"
		}
		if got := strings.Join(server.recorded(), ","); got != want {
			t.Fatalf("legacy %v: commands = %s, want %s", legacy, got, want)
		}
	}
}

// The server holds the credential of the password SASLprep makes, written out here by hand: the soft hyphen goes,
// the no-break space becomes a space, and e with a combining acute accent becomes é.
func TestDropMongoDBDatabaseSignsInWithANonASCIIPassword(t *testing.T) {
	server := &fakeSCRAMServer{password: "password café пароль"}
	port, _ := startFakeMongoDB(t, server.answer)
	password := "pass­word café пароль"
	if err := dropMongoDBDatabase(context.Background(), mongoRestoreTarget(port, password)); err != nil {
		t.Fatal(err)
	}
	if got := strings.Join(server.recorded(), ","); got != "saslStart admin,saslContinue admin,dropDatabase appdata,fsync admin" {
		t.Fatalf("commands = %s, want the database dropped", got)
	}
}

func TestDropMongoDBDatabaseSendsNothingWithAProhibitedPassword(t *testing.T) {
	server := &fakeSCRAMServer{password: "bell"}
	port, _ := startFakeMongoDB(t, server.answer)
	err := dropMongoDBDatabase(context.Background(), mongoRestoreTarget(port, "bell\u0007"))
	if err == nil || !strings.Contains(err.Error(), "SASLprep (RFC 4013) forbids") {
		t.Fatalf("error = %v, want the prohibited password refused", err)
	}
	if got := server.recorded(); len(got) > 0 {
		t.Fatalf("commands = %v, want none", got)
	}
}

func TestDropMongoDBDatabaseDropsNothingWithTheWrongPassword(t *testing.T) {
	server := &fakeSCRAMServer{password: "the-real-password"}
	port, _ := startFakeMongoDB(t, server.answer)
	err := dropMongoDBDatabase(context.Background(), mongoRestoreTarget(port, "a-wrong-password"))
	var refused *mongoCommandError
	if !errors.As(err, &refused) || refused.code != mongoAuthenticationFailed || !strings.Contains(err.Error(), "the user or the password is wrong") {
		t.Fatalf("error = %v, want the refused sign-in", err)
	}
	if got := strings.Join(server.recorded(), ","); got != "saslStart admin,saslContinue admin" {
		t.Fatalf("commands = %s, want no dropDatabase", got)
	}
}

func TestDropMongoDBDatabaseDropsNothingOnAServerWithAForgedSignature(t *testing.T) {
	server := &fakeSCRAMServer{password: "secret", forgeSignature: true}
	port, _ := startFakeMongoDB(t, server.answer)
	err := dropMongoDBDatabase(context.Background(), mongoRestoreTarget(port, "secret"))
	if err == nil || !strings.Contains(err.Error(), "signature does not match") {
		t.Fatalf("error = %v, want the forged signature refused", err)
	}
	if got := strings.Join(server.recorded(), ","); got != "saslStart admin,saslContinue admin" {
		t.Fatalf("commands = %s, want no dropDatabase", got)
	}
}

// MongoDB keeps a dropped database's files until its next checkpoint, so a user that may not take one still empties it.
func TestDropMongoDBDatabaseDoesWithoutACheckpoint(t *testing.T) {
	server := &fakeSCRAMServer{password: "secret"}
	port, _ := startFakeMongoDB(t, func(session int64, command []byte) []byte {
		if strings.Contains(string(command), "fsync\x00") {
			return bsonDocument("ok", 0.0, "errmsg", "not authorized on admin", "code", int32(13))
		}
		return server.answer(session, command)
	})
	if err := dropMongoDBDatabase(context.Background(), mongoRestoreTarget(port, "secret")); err != nil {
		t.Fatal(err)
	}
}

func TestMongoDBSizeCountsDataAndIndexes(t *testing.T) {
	for answer, want := range map[string]int64{
		string(bsonDocument("storageSize", 4096.0, "indexSize", int32(8192), "ok", 1.0)):                       12288,
		string(bsonDocument("storageSize", 4096.0, "indexSize", int32(8192), "totalSize", 16384.0, "ok", 1.0)): 16384,
	} {
		server := &fakeSCRAMServer{password: "secret"}
		port, _ := startFakeMongoDB(t, func(session int64, command []byte) []byte {
			if strings.Contains(string(command), "dbStats\x00") {
				return []byte(answer)
			}
			return server.answer(session, command)
		})
		size, err := mongoDBSize(context.Background(), mongoRestoreTarget(port, "secret"))
		if err != nil || size.DataBytes != want {
			t.Fatalf("size = %d, %v, want %d", size.DataBytes, err, want)
		}
	}
}

func TestMongoDBSizeAsksForTheRoomAnIndexNeeds(t *testing.T) {
	refused := func(code int32) []byte {
		return bsonDocument("ok", 0.0, "errmsg", "refused", "code", code)
	}
	for name, test := range map[string]struct {
		answer []byte
		want   int64
	}{
		"the setting":                   {bsonDocument("indexBuildMinAvailableDiskSpaceMB", 250.0, "ok", 1.0), 250 * mebibyte},
		"a user that may not read it":   {refused(13), 500 * mebibyte},
		"a server older than the limit": {refused(72), 0},
	} {
		server := &fakeSCRAMServer{password: "secret"}
		port, _ := startFakeMongoDB(t, func(session int64, command []byte) []byte {
			if strings.Contains(string(command), "getParameter\x00") {
				return test.answer
			}
			return server.answer(session, command)
		})
		size, err := mongoDBSize(context.Background(), mongoRestoreTarget(port, "secret"))
		if err != nil || size.Log != test.want {
			t.Errorf("%s: %d bytes, %v, want %d", name, size.Log, err, test.want)
		}
	}
}

func TestDropMongoDBDatabaseReportsARefusedDrop(t *testing.T) {
	server := &fakeSCRAMServer{password: "secret"}
	port, _ := startFakeMongoDB(t, func(session int64, command []byte) []byte {
		if strings.Contains(string(command), "dropDatabase\x00") {
			return bsonDocument("ok", 0.0, "errmsg", "not authorized on appdata", "code", int32(13))
		}
		return server.answer(session, command)
	})
	err := dropMongoDBDatabase(context.Background(), mongoRestoreTarget(port, "secret"))
	if err == nil || !strings.Contains(err.Error(), "dropDatabase failed: not authorized on appdata (13)") {
		t.Fatalf("error = %v, want the refused drop", err)
	}
}

// mongoDBRestoreExecutor runs a MongoDB Backup and returns the executor and spec that restore it into the fake server,
// with the file the fake mongorestore records its run in.
func mongoDBRestoreExecutor(t *testing.T, server *fakeSCRAMServer, password string) (Executor, run.Spec, string) {
	t.Helper()
	toolRoot := t.TempDir()
	binDir := filepath.Join(toolRoot, "mongodb", "bin")
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		t.Fatal(err)
	}
	calls := filepath.Join(t.TempDir(), "calls")
	writeExecutable(t, filepath.Join(binDir, "mongodump"), "#!/bin/sh\nprintf 'mongodb-archive'")
	writeExecutable(t, filepath.Join(binDir, "mongorestore"), "#!/bin/sh\ncat > /dev/null\necho mongorestore >> '"+calls+"'")
	port, _ := startFakeMongoDB(t, func(session int64, command []byte) []byte {
		if _, err := os.Stat(calls); err == nil {
			t.Error("the fake server was sent a command after mongorestore ran")
		}
		return server.answer(session, command)
	})
	spec := testSpec()
	spec.Engine = run.EngineMongoDB
	spec.Database = run.Database{
		Host: "127.0.0.1", Port: port, Name: "appdata", SourceName: "appdata", Username: "owner", Password: password,
		Version: "8.0", AuthSource: "admin",
	}
	executor := Executor{
		Backend: blobtest.New(), ToolRoot: toolRoot, TempRoot: t.TempDir(),
		DatabaseReadinessTimeout: time.Second, DatabaseReadinessRetry: 10 * time.Millisecond,
	}
	if _, err := executor.Execute(context.Background(), spec); err != nil {
		t.Fatal(err)
	}
	spec.Action = run.ActionRestore
	return executor, spec, calls
}

// A restore replaces the database: a collection made after the Backup, or one an earlier restore brought in (which
// Undo restore must take away), goes with the database, which is dropped before mongorestore writes the Backup.
func TestRestoreDropsTheMongoDBDatabaseBeforeWritingTheBackup(t *testing.T) {
	server := &fakeSCRAMServer{password: "database-secret"}
	executor, spec, calls := mongoDBRestoreExecutor(t, server, "database-secret")
	if _, err := executor.Execute(context.Background(), spec); err != nil {
		t.Fatal(err)
	}
	if got := strings.Join(server.recorded(), ","); !strings.HasSuffix(got, "saslStart admin,saslContinue admin,dropDatabase appdata,fsync admin") {
		t.Fatalf("commands = %s, want the database dropped", got)
	}
	if got, _ := os.ReadFile(calls); string(got) != "mongorestore\n" {
		t.Fatalf("mongorestore ran %q, want once", got)
	}
}

func TestAMongoDBRestoreThatCannotSignInLeavesTheDatabaseAlone(t *testing.T) {
	server := &fakeSCRAMServer{password: "database-secret"}
	executor, spec, calls := mongoDBRestoreExecutor(t, server, "a-wrong-password")
	_, err := executor.Execute(context.Background(), spec)
	var failure *ExecutionError
	if !errors.As(err, &failure) || failure.Code != ErrorDatabaseCommand {
		t.Fatalf("restore ended with %v, want %s", err, ErrorDatabaseCommand)
	}
	if got := strings.Join(server.recorded(), ","); strings.Contains(got, "dropDatabase") {
		t.Fatalf("commands = %s, want no dropDatabase", got)
	}
	if got, _ := os.ReadFile(calls); len(got) > 0 {
		t.Fatalf("mongorestore ran after a refused sign-in: %q", got)
	}
}

// The database may still be crashing on its full Volume when its saved copy goes back.
func TestPuttingAMongoDBCopyBackWaitsForTheDatabaseToAnswerAgain(t *testing.T) {
	shuttingDown := bsonDocument("ok", 0.0, "errmsg", "interrupted at shutdown", "code", int32(11600))
	for name, crashing := range map[string][]byte{"dropped connections": nil, "refused commands": shuttingDown} {
		t.Run(name, func(t *testing.T) {
			server := &fakeSCRAMServer{password: "secret"}
			port, sessions := startFakeMongoDB(t, func(session int64, command []byte) []byte {
				if session <= 3 {
					return crashing
				}
				return server.answer(session, command)
			})
			spec := run.Spec{
				Action: run.ActionRestore, Engine: run.EngineMongoDB, Database: mongoRestoreTarget(port, "secret"),
				Volume: &run.Volume{Path: t.TempDir()}, Dump: &run.Dump{DumpBytes: 1},
			}
			executor := Executor{DatabaseReadinessTimeout: 5 * time.Second, DatabaseReadinessRetry: 10 * time.Millisecond}
			if err := executor.awaitDatabase(context.Background(), spec); err != nil {
				t.Fatal(err)
			}
			if got := sessions.Load(); got != 4 {
				t.Fatalf("went on after %d sessions, want the first that answers", got)
			}
		})
	}
}

func TestPuttingAMongoDBCopyBackDoesNotWaitOutARefusedSignIn(t *testing.T) {
	server := &fakeSCRAMServer{password: "secret"}
	port, sessions := startFakeMongoDB(t, server.answer)
	spec := run.Spec{
		Action: run.ActionRestore, Engine: run.EngineMongoDB, Database: mongoRestoreTarget(port, "a-wrong-password"),
		Volume: &run.Volume{Path: t.TempDir()}, Dump: &run.Dump{DumpBytes: 1},
	}
	executor := Executor{DatabaseReadinessTimeout: 5 * time.Second, DatabaseReadinessRetry: 10 * time.Millisecond}
	if err := executor.awaitDatabase(context.Background(), spec); err != nil || sessions.Load() != 1 {
		t.Fatalf("%d sessions: %v, want one that is answered", sessions.Load(), err)
	}
}
