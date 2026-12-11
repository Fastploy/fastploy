// SPDX-License-Identifier: Apache-2.0

package engine

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/fastploy/fastploy/backup-runner/internal/pipeline"
	"github.com/fastploy/fastploy/backup-runner/internal/run"
)

func TestBuildPostgreSQLBackupUsesPgpassWithoutExposingPassword(t *testing.T) {
	database := testDatabase()
	database.Password = "danger:secret\\with\nnewline"
	database.Version = "18.2"

	plan, err := Build(t.TempDir(), "/tools", run.ActionBackup, run.EnginePostgreSQL, database)
	if err != nil {
		t.Fatal(err)
	}
	defer plan.Cleanup()

	if plan.Codec != pipeline.CodecNone {
		t.Fatalf("PostgreSQL custom dumps must not be wrapped in another codec: %s", plan.Codec)
	}
	if plan.Command.Binary != "/tools/postgresql/postgresql-18/bin/pg_dump" {
		t.Fatalf("unexpected binary: %s", plan.Command.Binary)
	}
	assertSecretAbsent(t, database.Password, plan.Command.Args, plan.Command.Env)

	pgpass := envValue(plan.Command.Env, "PGPASSFILE")
	info, err := os.Stat(pgpass)
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("pgpass permissions = %o, want 600", info.Mode().Perm())
	}
	contents, err := os.ReadFile(pgpass)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(contents), `danger\:secret\\withnewline`) {
		t.Fatalf("pgpass was not escaped safely: %q", contents)
	}
}

func TestBuildPostgreSQLBackupCompressesInEachClientsSyntax(t *testing.T) {
	for version, want := range map[string][]string{
		"13": {"-Z", "5"},
		"14": {"-Z", "5"},
		"15": {"-Z", "5"},
		"16": {"--compress=zstd:5"},
		"18": {"--compress=zstd:5"},
		"19": {"--compress=zstd:5"},
	} {
		database := testDatabase()
		database.Version = version
		plan, err := Build(t.TempDir(), "/tools", run.ActionBackup, run.EnginePostgreSQL, database)
		if err != nil {
			t.Fatal(err)
		}
		args := plan.Command.Args
		if got := args[len(args)-len(want):]; strings.Join(got, " ") != strings.Join(want, " ") {
			t.Fatalf("PostgreSQL %s compression = %v, want %v", version, got, want)
		}
		_ = plan.Cleanup()
	}
}

func TestBuildMySQLPlansExactlyTheBundledClientSeries(t *testing.T) {
	for version, client := range map[string]string{"5.7": "5.7", "8": "8.0", "8.0.39": "8.0", "8.4": "8.4", "9": "9", "9.7": "9", "26.7": "26"} {
		database := testDatabase()
		database.Version = version
		plan, err := Build(t.TempDir(), "/tools", run.ActionBackup, run.EngineMySQL, database)
		if err != nil {
			t.Fatalf("MySQL %s: %v", version, err)
		}
		if plan.Command.Binary != "/tools/mysql/mysql-"+client+"/bin/mysqldump" {
			t.Fatalf("MySQL %s uses %s", version, plan.Command.Binary)
		}
		_ = plan.Cleanup()
	}
	for _, version := range []string{"5.6", "8.1", "8.2", "8.3", "10", "25", "27"} {
		database := testDatabase()
		database.Version = version
		if _, err := Build(t.TempDir(), "/tools", run.ActionBackup, run.EngineMySQL, database); err == nil || !strings.Contains(err.Error(), "unsupported MySQL version") {
			t.Fatalf("MySQL %s: expected unsupported version, got %v", version, err)
		}
	}
}

func TestBuildMongoDBRestoresTheBackedUpDatabaseIntoTheTarget(t *testing.T) {
	database := testDatabase()
	database.Version = "7.0"
	database.Name = "fastploy_verify"
	database.SourceName = "appdata"

	for _, action := range []run.Action{run.ActionRestore, run.ActionVerify} {
		plan, err := Build(t.TempDir(), "/tools", action, run.EngineMongoDB, database)
		if err != nil {
			t.Fatal(err)
		}
		args := strings.Join(plan.Command.Args, " ")
		if !strings.HasSuffix(args, "--stopOnError --nsInclude=appdata.* --nsFrom=appdata.* --nsTo=fastploy_verify.*") {
			t.Fatalf("%s must select the dumped namespace and rename it: %s", action, args)
		}
		_ = plan.Cleanup()
	}

	database.Name = "appdata"
	plan, err := Build(t.TempDir(), "/tools", run.ActionRestore, run.EngineMongoDB, database)
	if err != nil {
		t.Fatal(err)
	}
	defer plan.Cleanup()
	if args := strings.Join(plan.Command.Args, " "); !strings.HasSuffix(args, "--nsInclude=appdata.*") || strings.Contains(args, "--nsFrom") {
		t.Fatalf("a restore into the same database name needs no rename: %s", args)
	}
}

func TestBuildMongoDBRestoreRefusesToGuessTheDumpedDatabase(t *testing.T) {
	database := testDatabase()
	database.Version = "7.0"

	_, err := Build(t.TempDir(), "/tools", run.ActionVerify, run.EngineMongoDB, database)
	if err == nil || !strings.Contains(err.Error(), "backed-up database name") {
		t.Fatalf("expected a missing source database error, got %v", err)
	}
}

func TestBuildMySQLRestoreUsesDefaultsFileAndZstd(t *testing.T) {
	database := testDatabase()
	database.Version = "9.1"

	plan, err := Build(t.TempDir(), "/tools", run.ActionRestore, run.EngineMySQL, database)
	if err != nil {
		t.Fatal(err)
	}
	defer plan.Cleanup()

	if plan.Command.Binary != "/tools/mysql/mysql-9/bin/mysql" {
		t.Fatalf("unexpected binary: %s", plan.Command.Binary)
	}
	if plan.Codec != pipeline.CodecZstd {
		t.Fatalf("MySQL logical restores must decode zstd: %s", plan.Codec)
	}
	assertSecretAbsent(t, database.Password, plan.Command.Args, plan.Command.Env)
	defaultsFile := strings.TrimPrefix(plan.Command.Args[0], "--defaults-file=")
	info, err := os.Stat(defaultsFile)
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("defaults file permissions = %o, want 600", info.Mode().Perm())
	}
	defaults, err := os.ReadFile(defaultsFile)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(defaults), "\nssl-mode=PREFERRED\n") {
		t.Fatalf("MySQL must use TLS when the server offers it, or caching_sha2_password refuses a cold sign-in:\n%s", defaults)
	}
}

func TestTheMySQLClientsReadADumpAsOnlySQL(t *testing.T) {
	for engine, version := range map[run.Engine]string{run.EngineMySQL: "8.4", run.EngineMariaDB: "11.4"} {
		database := testDatabase()
		database.Version = version
		plan, err := Build(t.TempDir(), "/tools", run.ActionRestore, engine, database)
		if err != nil {
			t.Fatal(err)
		}
		for _, command := range []pipeline.Command{plan.Command, plan.ReportCommand, plan.SizeCommand, plan.EmptyCommand} {
			defaults, err := os.ReadFile(strings.TrimPrefix(command.Args[0], "--defaults-file="))
			if err != nil {
				t.Fatal(err)
			}
			if _, client, _ := strings.Cut(string(defaults), "\n[mysql]\n"); client != "binary-mode\nlocal-infile=0\n" {
				t.Fatalf("%s: the client must run no commands of its own and send no files, got %q", engine, client)
			}
		}
		_ = plan.Cleanup()
	}
}

func TestBuildMariaDBBackupSelectsModernClient(t *testing.T) {
	for version, client := range map[string]string{"10.1": "10.6", "10.11": "12.3", "11.4": "12.3", "12.3": "12.3", "13.0": "13.0"} {
		database := testDatabase()
		database.Version = version
		plan, err := Build(t.TempDir(), "/tools", run.ActionBackup, run.EngineMariaDB, database)
		if err != nil {
			t.Fatalf("MariaDB %s: %v", version, err)
		}
		if plan.Command.Binary != "/tools/mariadb/mariadb-"+client+"/bin/mariadb-dump" {
			t.Fatalf("MariaDB %s uses %s", version, plan.Command.Binary)
		}
		if plan.Codec != pipeline.CodecZstd {
			t.Fatalf("MariaDB logical backups must use zstd: %s", plan.Codec)
		}
		_ = plan.Cleanup()
	}
	database := testDatabase()
	database.Version = "14.0"
	if _, err := Build(t.TempDir(), "/tools", run.ActionBackup, run.EngineMariaDB, database); err == nil {
		t.Fatal("MariaDB 14 has no bundled client and must be refused")
	}
}

func TestBuildMongoDBSupportsTheBundledToolsRange(t *testing.T) {
	for version, supported := range map[string]bool{"3.6": false, "4.4": true, "7.0": true, "8.0": true, "9.0": true, "10.0": false} {
		database := testDatabase()
		database.Version = version
		plan, err := Build(t.TempDir(), "/tools", run.ActionBackup, run.EngineMongoDB, database)
		if supported != (err == nil) {
			t.Fatalf("MongoDB %s: supported = %v, error = %v", version, supported, err)
		}
		if err == nil {
			_ = plan.Cleanup()
		}
	}
}

func TestBuildMongoDBUsesProtectedConfigWithoutSecretArgs(t *testing.T) {
	database := testDatabase()
	database.Version = "7.0"
	database.AuthSource = "admin"

	plan, err := Build(t.TempDir(), "/tools", run.ActionBackup, run.EngineMongoDB, database)
	if err != nil {
		t.Fatal(err)
	}
	defer plan.Cleanup()

	if plan.Command.Binary != "/tools/mongodb/bin/mongodump" {
		t.Fatalf("unexpected binary: %s", plan.Command.Binary)
	}
	assertSecretAbsent(t, database.Password, plan.Command.Args, plan.Command.Env)
	configPath := strings.TrimPrefix(plan.Command.Args[0], "--config=")
	if filepath.Dir(configPath) == "." {
		t.Fatal("MongoDB credential config must use an absolute temp path")
	}
	contents, err := os.ReadFile(configPath)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(contents), "password:") || !strings.Contains(string(contents), "uri:") {
		t.Fatalf("MongoDB config is incomplete: %q", contents)
	}
}

func TestBuildClickHouseKeepsCredentialsInAProtectedFile(t *testing.T) {
	database := testDatabase()
	database.Version = "26.8"

	for action, verb := range map[run.Action]string{run.ActionBackup: "dump", run.ActionRestore: "restore", run.ActionVerify: "restore"} {
		plan, err := Build(t.TempDir(), "/tools", action, run.EngineClickHouse, database)
		if err != nil {
			t.Fatal(err)
		}
		if plan.Command.Binary != "/tools/clickhouse/bin/fastploy-clickhouse" || plan.Command.Args[0] != verb {
			t.Fatalf("unexpected %s command: %s %v", action, plan.Command.Binary, plan.Command.Args)
		}
		if plan.ReportCommand.Args[0] != "report" || plan.Codec != pipeline.CodecZstd {
			t.Fatalf("unexpected report or codec: %v %s", plan.ReportCommand.Args, plan.Codec)
		}
		assertSecretAbsent(t, database.Password, plan.Command.Args, plan.Command.Env)
		info, err := os.Stat(plan.Command.Args[2])
		if err != nil || info.Mode().Perm() != 0o600 {
			t.Fatalf("ClickHouse connection file must be private: %v %v", info, err)
		}
		contents, _ := os.ReadFile(plan.Command.Args[2])
		if !strings.Contains(string(contents), `"url":"http://`) || !strings.Contains(string(contents), database.Password) {
			t.Fatalf("ClickHouse connection file is incomplete: %q", contents)
		}
		_ = plan.Cleanup()
	}
	database.Version = "23.8"
	if _, err := Build(t.TempDir(), "/tools", run.ActionBackup, run.EngineClickHouse, database); err == nil || !strings.Contains(err.Error(), "unsupported ClickHouse version") {
		t.Fatalf("expected unsupported ClickHouse version, got %v", err)
	}
}

func TestBuildRejectsUnsupportedVersion(t *testing.T) {
	database := testDatabase()
	database.Version = "20"
	_, err := Build(t.TempDir(), "/tools", run.ActionBackup, run.EnginePostgreSQL, database)
	if err == nil || !strings.Contains(err.Error(), "unsupported PostgreSQL version") {
		t.Fatalf("expected unsupported version error, got %v", err)
	}
}

func TestBuildVerificationCreatesAProtectedRestorePlan(t *testing.T) {
	tempRoot := t.TempDir()
	database := testDatabase()
	database.Version = "8.4"
	plan, err := Build(tempRoot, "/tools", run.ActionVerify, run.EngineMySQL, database)
	if err != nil {
		t.Fatal(err)
	}
	defer plan.Cleanup()
	if plan.Codec != pipeline.CodecZstd || plan.Command.Binary != "/tools/mysql/mysql-8.4/bin/mysql" {
		t.Fatalf("unexpected verification plan: %#v", plan)
	}
	entries, err := os.ReadDir(tempRoot)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 1 {
		t.Fatalf("verification did not create its protected credential directory: %v", entries)
	}
}

func testDatabase() run.Database {
	return run.Database{
		Host:     "database.internal",
		Port:     5432,
		Name:     "application",
		Username: "backup-user",
		Password: "secret-password",
		Version:  "18",
		SSLMode:  "disable",
	}
}

func assertSecretAbsent(t *testing.T, secret string, values ...[]string) {
	t.Helper()
	for _, list := range values {
		for _, value := range list {
			if strings.Contains(value, secret) {
				t.Fatalf("secret exposed in process configuration: %q", value)
			}
		}
	}
}

func envValue(environment []string, name string) string {
	prefix := name + "="
	for _, value := range environment {
		if strings.HasPrefix(value, prefix) {
			return strings.TrimPrefix(value, prefix)
		}
	}
	return ""
}

func TestBuildPostgreSQLRestoreEmptiesTheDatabaseFirstAndOnlyARestoreDoes(t *testing.T) {
	database := testDatabase()
	database.Version = "18"
	for action, empties := range map[run.Action]bool{run.ActionRestore: true, run.ActionVerify: false, run.ActionBackup: false} {
		plan, err := Build(t.TempDir(), "/tools", action, run.EnginePostgreSQL, database)
		if err != nil {
			t.Fatal(err)
		}
		args := strings.Join(plan.EmptyCommand.Args, " ")
		if got := plan.EmptyCommand.Binary == "/tools/postgresql/postgresql-18/bin/psql" &&
			strings.Contains(args, "ON_ERROR_STOP=1") && strings.Contains(args, "DROP SCHEMA %I CASCADE"); got != empties {
			t.Fatalf("%s empties the database: %v, want %v (%s %s)", action, got, empties, plan.EmptyCommand.Binary, args)
		}
		assertSecretAbsent(t, database.Password, plan.EmptyCommand.Args, plan.EmptyCommand.Env)
		plan.Cleanup()
	}
}

func TestBuildAsksEveryEngineForTheDatabasesSize(t *testing.T) {
	database := testDatabase()
	for engine, test := range map[run.Engine]struct{ version, binary, query string }{
		run.EnginePostgreSQL: {"18", "postgresql/postgresql-18/bin/psql", "pg_database_size(current_database())"},
		run.EngineMySQL:      {"9.7", "mysql/mysql-9/bin/mysql", "information_schema_stats_expiry = 0"},
		run.EngineMariaDB:    {"12.3", "mariadb/mariadb-12.3/bin/mariadb", "@@log_bin FROM information_schema.TABLES"},
		run.EngineClickHouse: {"26.8", "clickhouse/bin/fastploy-clickhouse", "size -config"},
	} {
		database.Version = test.version
		plan, err := Build(t.TempDir(), "/tools", run.ActionRestore, engine, database)
		if err != nil {
			t.Fatal(err)
		}
		args := strings.Join(plan.SizeCommand.Args, " ")
		if plan.SizeCommand.Binary != "/tools/"+test.binary || !strings.Contains(args, test.query) {
			t.Errorf("%s: %s %s", engine, plan.SizeCommand.Binary, args)
		}
		assertSecretAbsent(t, database.Password, plan.SizeCommand.Args, plan.SizeCommand.Env)
		plan.Cleanup()
	}
}

func TestBuildMySQLAndMariaDBRestoresDropAndMakeTheDatabaseFirst(t *testing.T) {
	database := testDatabase()
	database.Name = "shop`db"
	for engine, version := range map[run.Engine]string{run.EngineMySQL: "8.4", run.EngineMariaDB: "11.4"} {
		database.Version = version
		for action, empties := range map[run.Action]bool{run.ActionRestore: true, run.ActionVerify: false, run.ActionBackup: false} {
			plan, err := Build(t.TempDir(), "/tools", action, engine, database)
			if err != nil {
				t.Fatal(err)
			}
			args := strings.Join(plan.EmptyCommand.Args, " ")
			want := "DROP DATABASE IF EXISTS `shop``db`; CREATE DATABASE `shop``db`;"
			if got := strings.HasSuffix(args, want) && strings.HasPrefix(args, "--defaults-file="); got != empties {
				t.Fatalf("%s %s empties the database: %v, want %v (%s)", engine, action, got, empties, args)
			}
			assertSecretAbsent(t, database.Password, plan.EmptyCommand.Args, plan.EmptyCommand.Env)
			plan.Cleanup()
		}
	}
}
