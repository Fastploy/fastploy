// SPDX-License-Identifier: Apache-2.0

package engine

import (
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"github.com/fastploy/fastploy/backup-runner/internal/clickhouse"
	"github.com/fastploy/fastploy/backup-runner/internal/pipeline"
	"github.com/fastploy/fastploy/backup-runner/internal/run"
)

type Plan struct {
	Command       pipeline.Command
	ReportCommand pipeline.Command
	// Permissions restore what pg_restore leaves out (PostgreSQL only, and no backup).
	Permissions *Permissions
	// SizeCommand answers the database's Size.
	SizeCommand pipeline.Command
	// ExtensionsCommand lists the database's extensions (PostgreSQL only): a backup records the source's, and a
	// verification reports the restored database's, so the control plane can tell one that lost an extension.
	ExtensionsCommand pipeline.Command
	// EmptyCommand empties the database before a restore writes the Backup into it (PostgreSQL, MySQL and MariaDB), so
	// the restore replaces the database: their dumps drop and make only the objects the Backup has. The runner empties
	// a MongoDB database itself (application.dropMongoDBDatabase), and ClickHouse's restore replaces the database.
	EmptyCommand pipeline.Command
	Codec        pipeline.Codec
	Cleanup      func() error
}

var versionPattern = regexp.MustCompile(`^(\d+)(?:\.(\d+))?`)

func Build(tempRoot, toolRoot string, action run.Action, engine run.Engine, database run.Database) (Plan, error) {
	if action != run.ActionBackup && action != run.ActionRestore && action != run.ActionVerify {
		return Plan{}, errors.New("database engine plan requires a backup, restore, or verification action")
	}
	credentialDir, err := os.MkdirTemp(tempRoot, "fastploy-backup-credentials-")
	if err != nil {
		return Plan{}, fmt.Errorf("create credential directory: %w", err)
	}
	if err := os.Chmod(credentialDir, 0o700); err != nil {
		_ = os.RemoveAll(credentialDir)
		return Plan{}, fmt.Errorf("protect credential directory: %w", err)
	}
	cleanup := func() error { return os.RemoveAll(credentialDir) }

	var plan Plan
	switch engine {
	case run.EnginePostgreSQL:
		plan, err = postgreSQLPlan(credentialDir, toolRoot, action, database)
	case run.EngineMySQL:
		plan, err = mysqlPlan(credentialDir, toolRoot, action, database)
	case run.EngineMariaDB:
		plan, err = mariaDBPlan(credentialDir, toolRoot, action, database)
	case run.EngineMongoDB:
		plan, err = mongoDBPlan(credentialDir, toolRoot, action, database)
	case run.EngineClickHouse:
		plan, err = clickHousePlan(credentialDir, toolRoot, action, database)
	default:
		err = errors.New("unsupported database engine")
	}
	if err != nil {
		_ = cleanup()
		return Plan{}, err
	}
	plan.Cleanup = cleanup
	return plan, nil
}

// emptyPostgreSQLDatabase drops every schema of the database, with all it holds, then makes an empty public schema
// as PostgreSQL makes one. A schema an extension made, such as pg_cron's, stays with its extension. The database's own
// default privileges go back to PostgreSQL's, or the restored tables would get grants their dump does not have; only a
// superuser may change every role's.
const emptyPostgreSQLDatabase = `DO $fastploy$
DECLARE
    schema_name name;
    defaults record;
    item record;
BEGIN
    FOR schema_name IN
        SELECT n.nspname FROM pg_namespace n
        WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname !~ '^pg_(toast|temp_)'
          AND NOT EXISTS (
              SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_namespace'::regclass AND d.objid = n.oid AND d.deptype = 'e'
          )
    LOOP
        EXECUTE format('DROP SCHEMA %I CASCADE', schema_name);
    END LOOP;
    CREATE SCHEMA public;
    IF current_setting('server_version_num')::int >= 150000 THEN
        EXECUTE 'ALTER SCHEMA public OWNER TO pg_database_owner';
        GRANT USAGE ON SCHEMA public TO PUBLIC;
    ELSE
        GRANT ALL ON SCHEMA public TO PUBLIC;
    END IF;
    IF (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
        FOR defaults IN
            SELECT defaclrole::regrole AS role, defaclacl AS granted,
                acldefault(CASE defaclobjtype WHEN 'S' THEN 's' ELSE defaclobjtype END, defaclrole) AS initial,
                CASE defaclobjtype WHEN 'r' THEN 'TABLES' WHEN 'S' THEN 'SEQUENCES' WHEN 'f' THEN 'FUNCTIONS'
                    WHEN 'T' THEN 'TYPES' WHEN 'n' THEN 'SCHEMAS' ELSE 'LARGE OBJECTS' END AS objects
            FROM pg_default_acl WHERE defaclnamespace = 0
        LOOP
            FOR item IN SELECT DISTINCT grantee FROM aclexplode(defaults.granted) LOOP
                EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %s REVOKE ALL ON %s FROM %s', defaults.role,
                    defaults.objects, CASE item.grantee WHEN 0 THEN 'PUBLIC' ELSE item.grantee::regrole::text END);
            END LOOP;
            FOR item IN SELECT grantee, privilege_type FROM aclexplode(defaults.initial) LOOP
                EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %s GRANT %s ON %s TO %s', defaults.role, item.privilege_type,
                    defaults.objects, CASE item.grantee WHEN 0 THEN 'PUBLIC' ELSE item.grantee::regrole::text END);
            END LOOP;
        END LOOP;
    END IF;
END
$fastploy$;`

func postgreSQLPlan(credentialDir, toolRoot string, action run.Action, database run.Database) (Plan, error) {
	major, _, err := parseVersion(database.Version)
	if err != nil || major < 12 || major > 19 {
		return Plan{}, fmt.Errorf("unsupported PostgreSQL version: %s", database.Version)
	}
	pgpassPath := filepath.Join(credentialDir, "pgpass")
	pgpass := strings.Join([]string{
		escapePgpass(database.Host),
		strconv.Itoa(database.Port),
		escapePgpass(database.Name),
		escapePgpass(database.Username),
		escapePgpass(database.Password),
	}, ":") + "\n"
	if err := writeSecret(pgpassPath, []byte(pgpass)); err != nil {
		return Plan{}, err
	}

	common := []string{
		"--no-password",
		"-h", database.Host,
		"-p", strconv.Itoa(database.Port),
		"-U", database.Username,
		"-d", database.Name,
		"--verbose",
	}
	command := pipeline.Command{
		Env: []string{
			"PGPASSFILE=" + pgpassPath,
			"PGCLIENTENCODING=UTF8",
			"PGCONNECT_TIMEOUT=30",
			"PGSSLMODE=" + normalizedPostgreSQLSSLMode(database.SSLMode),
			"LC_ALL=C.UTF-8",
			"LANG=C.UTF-8",
		},
	}
	reportCommand := pipeline.Command{
		Binary: filepath.Join(toolRoot, "postgresql", fmt.Sprintf("postgresql-%d", major), "bin", "psql"),
		Args: []string{
			"--no-password", "-h", database.Host, "-p", strconv.Itoa(database.Port), "-U", database.Username,
			"-d", database.Name, "-At", "-F", "\t", "-c",
			"SELECT COUNT(DISTINCT schemaname), COUNT(*), pg_database_size(current_database()) FROM pg_tables WHERE schemaname NOT IN ('pg_catalog', 'information_schema');",
		},
		Env: command.Env,
	}
	sizeCommand := pipeline.Command{
		Binary: reportCommand.Binary,
		Args: []string{
			"--no-password", "-h", database.Host, "-p", strconv.Itoa(database.Port), "-U", database.Username,
			"-d", database.Name, "-At", "-F", "\t", "-c",
			"SELECT pg_database_size(current_database()), pg_size_bytes(current_setting('max_wal_size'));",
		},
		Env: command.Env,
	}
	extensionsCommand := pipeline.Command{
		Binary: reportCommand.Binary,
		Args: []string{
			"--no-password", "-h", database.Host, "-p", strconv.Itoa(database.Port), "-U", database.Username,
			"-d", database.Name, "-At", "-c",
			"SELECT COALESCE(string_agg(extname, ',' ORDER BY extname), '') FROM pg_extension WHERE extname <> 'plpgsql';",
		},
		Env: command.Env,
	}
	binDir := filepath.Join(toolRoot, "postgresql", fmt.Sprintf("postgresql-%d", major), "bin")
	if action == run.ActionBackup {
		command.Binary = filepath.Join(binDir, "pg_dump")
		command.Args = append([]string{"-Fc"}, common...)
		// pg_dump reads method:level only from 16: 15 rejects zstd:5, and 14 reads it as level 0, no compression.
		if major <= 15 {
			command.Args = append(command.Args, "-Z", "5")
		} else {
			command.Args = append(command.Args, "--compress=zstd:5")
		}
	} else {
		command.Binary = filepath.Join(binDir, "pg_restore")
		command.Args = append([]string{"-Fc"}, common...)
		command.Args = append(command.Args, "--clean", "--if-exists", "--no-owner", "--no-acl", "--exit-on-error")
	}
	plan := Plan{
		Command: command, ReportCommand: reportCommand, SizeCommand: sizeCommand, ExtensionsCommand: extensionsCommand,
		Codec: pipeline.CodecNone,
	}
	if action != run.ActionBackup {
		plan.Permissions = &Permissions{Command: pipeline.Command{
			Binary: reportCommand.Binary,
			Args: []string{
				"-X", "--no-password", "-h", database.Host, "-p", strconv.Itoa(database.Port), "-U", database.Username,
				"-d", database.Name, "-v", "VERBOSITY=verbose", "-qAt",
			},
			Env: command.Env,
		}}
	}
	if action == run.ActionRestore {
		plan.EmptyCommand = pipeline.Command{
			Binary: reportCommand.Binary,
			Args: []string{
				"--no-password", "-h", database.Host, "-p", strconv.Itoa(database.Port), "-U", database.Username,
				"-d", database.Name, "-v", "ON_ERROR_STOP=1", "-q", "-c", emptyPostgreSQLDatabase,
			},
			Env: command.Env,
		}
	}
	return plan, nil
}

func mysqlPlan(credentialDir, toolRoot string, action run.Action, database run.Database) (Plan, error) {
	major, minor, err := parseVersion(database.Version)
	if err != nil {
		return Plan{}, fmt.Errorf("unsupported MySQL version: %s", database.Version)
	}
	version := ""
	switch {
	case major == 5 && minor == 7:
		version = "5.7"
	case major == 8 && minor == 0:
		version = "8.0"
	case major == 8 && minor == 4:
		version = "8.4"
	case major == 9:
		version = "9"
	case major == 26:
		version = "26"
	default:
		return Plan{}, fmt.Errorf("unsupported MySQL version: %s", database.Version)
	}
	defaultsPath, err := writeMySQLDefaults(credentialDir, database, mysqlSSLLines(database.SSLMode))
	if err != nil {
		return Plan{}, err
	}
	command := pipeline.Command{Env: []string{"MYSQL_PWD=", "LC_ALL=C.UTF-8", "LANG=C.UTF-8"}}
	binDir := filepath.Join(toolRoot, "mysql", "mysql-"+version, "bin")
	if action == run.ActionBackup {
		command.Binary = filepath.Join(binDir, "mysqldump")
		command.Args = []string{
			"--defaults-file=" + defaultsPath,
			"--single-transaction",
			"--routines",
			"--triggers",
			"--events",
			"--set-gtid-purged=OFF",
			"--quick",
			"--skip-add-locks",
			"--max-allowed-packet=1G",
			database.Name,
		}
	} else {
		command.Binary = filepath.Join(binDir, "mysql")
		command.Args = []string{"--defaults-file=" + defaultsPath, "--max-allowed-packet=1G", database.Name}
	}
	reportCommand := pipeline.Command{
		Binary: filepath.Join(binDir, "mysql"),
		Args: []string{
			"--defaults-file=" + defaultsPath, "--batch", "--skip-column-names", database.Name, "-e",
			"SELECT COUNT(DISTINCT TABLE_SCHEMA), COUNT(*), COALESCE(SUM(DATA_LENGTH + INDEX_LENGTH), 0) FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE();",
		},
		Env: command.Env,
	}
	return Plan{
		Command: command, ReportCommand: reportCommand, Codec: pipeline.CodecZstd,
		// MySQL 8 keeps its tables' statistics for a day unless asked for newer ones.
		SizeCommand:  mySQLSize(reportCommand, "/*!80000 SET SESSION information_schema_stats_expiry = 0 */; "),
		EmptyCommand: emptyMySQLDatabase(action, reportCommand.Binary, defaultsPath, database.Name, command.Env),
	}, nil
}

func mariaDBPlan(credentialDir, toolRoot string, action run.Action, database run.Database) (Plan, error) {
	major, minor, err := parseVersion(database.Version)
	if err != nil || major < 5 || major > 13 {
		return Plan{}, fmt.Errorf("unsupported MariaDB version: %s", database.Version)
	}
	clientVersion := "12.3"
	switch {
	case major == 13:
		clientVersion = "13.0"
	case major == 5 || (major == 10 && minor == 1):
		clientVersion = "10.6"
	}
	defaultsPath, err := writeMySQLDefaults(credentialDir, database, mariaDBSSLLines(database.SSLMode))
	if err != nil {
		return Plan{}, err
	}
	command := pipeline.Command{Env: []string{"MYSQL_PWD=", "LC_ALL=C.UTF-8", "LANG=C.UTF-8"}}
	binDir := filepath.Join(toolRoot, "mariadb", "mariadb-"+clientVersion, "bin")
	if action == run.ActionBackup {
		command.Binary = filepath.Join(binDir, "mariadb-dump")
		command.Args = []string{
			"--defaults-file=" + defaultsPath,
			"--single-transaction",
			"--routines",
			"--triggers",
			"--events",
			"--quick",
			"--skip-add-locks",
			"--max-allowed-packet=1G",
			database.Name,
		}
	} else {
		command.Binary = filepath.Join(binDir, "mariadb")
		command.Args = []string{"--defaults-file=" + defaultsPath, "--max-allowed-packet=1G", database.Name}
	}
	reportCommand := pipeline.Command{
		Binary: filepath.Join(binDir, "mariadb"),
		Args: []string{
			"--defaults-file=" + defaultsPath, "--batch", "--skip-column-names", database.Name, "-e",
			"SELECT COUNT(DISTINCT TABLE_SCHEMA), COUNT(*), COALESCE(SUM(DATA_LENGTH + INDEX_LENGTH), 0) FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE();",
		},
		Env: command.Env,
	}
	return Plan{
		Command: command, ReportCommand: reportCommand, Codec: pipeline.CodecZstd, SizeCommand: mySQLSize(reportCommand, ""),
		EmptyCommand: emptyMySQLDatabase(action, reportCommand.Binary, defaultsPath, database.Name, command.Env),
	}, nil
}

// mySQLSize answers the Size of the database report reads, once before has run.
func mySQLSize(report pipeline.Command, before string) pipeline.Command {
	query := before + "SELECT COALESCE(SUM(DATA_LENGTH + INDEX_LENGTH + DATA_FREE), 0), @@log_bin FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE();"
	return pipeline.Command{
		Binary: report.Binary, Args: append(slices.Clone(report.Args[:len(report.Args)-1]), query), Env: report.Env,
	}
}

// emptyMySQLDatabase drops the database and makes it again, empty, before a restore: the dump drops and makes only
// the tables it has. The database's user holds ALL on it, which takes both; its grants name the database and stay.
func emptyMySQLDatabase(action run.Action, client, defaultsPath, name string, env []string) pipeline.Command {
	if action != run.ActionRestore {
		return pipeline.Command{}
	}
	quoted := "`" + strings.ReplaceAll(name, "`", "``") + "`"
	return pipeline.Command{
		Binary: client,
		Args: []string{
			"--defaults-file=" + defaultsPath, "--batch", "-e",
			"DROP DATABASE IF EXISTS " + quoted + "; CREATE DATABASE " + quoted + ";",
		},
		Env: env,
	}
}

func mongoDBPlan(credentialDir, toolRoot string, action run.Action, database run.Database) (Plan, error) {
	major, _, err := parseVersion(database.Version)
	if err != nil || major < 4 || major > 9 {
		return Plan{}, fmt.Errorf("unsupported MongoDB version: %s", database.Version)
	}
	authSource := database.AuthSource
	if authSource == "" {
		authSource = database.Name
	}
	connectionURL := url.URL{
		Scheme:   "mongodb",
		Host:     net.JoinHostPort(database.Host, strconv.Itoa(database.Port)),
		Path:     "/",
		RawQuery: url.Values{"authSource": []string{authSource}}.Encode(),
	}
	passwordJSON, _ := json.Marshal(database.Password)
	uriJSON, _ := json.Marshal(connectionURL.String())
	configPath := filepath.Join(credentialDir, "mongodb.yaml")
	if err := writeSecret(configPath, []byte("password: "+string(passwordJSON)+"\nuri: "+string(uriJSON)+"\n")); err != nil {
		return Plan{}, err
	}
	common := []string{
		"--config=" + configPath,
		"--username=" + database.Username,
		"--archive",
		"--gzip",
	}
	command := pipeline.Command{Env: []string{"LC_ALL=C.UTF-8", "LANG=C.UTF-8"}}
	binDir := filepath.Join(toolRoot, "mongodb", "bin")
	if action == run.ActionBackup {
		command.Binary = filepath.Join(binDir, "mongodump")
		command.Args = append(common, "--db="+database.Name)
	} else {
		args, err := mongoRestoreNamespaces(database)
		if err != nil {
			return Plan{}, err
		}
		command.Binary = filepath.Join(binDir, "mongorestore")
		command.Args = append(append(common, "--stopOnError"), args...)
	}
	return Plan{Command: command, Codec: pipeline.CodecNone}, nil
}

// mongoRestoreNamespaces restores the dumped database's collections into the target database. mongorestore
// matches --nsInclude against the archive's own namespaces, which mongodump --db named after the source
// database; a filter on any other name restores nothing and still succeeds.
func mongoRestoreNamespaces(database run.Database) ([]string, error) {
	if database.SourceName == "" {
		return nil, errors.New("MongoDB restore requires the backed-up database name")
	}
	args := []string{"--nsInclude=" + database.SourceName + ".*"}
	if database.SourceName != database.Name {
		args = append(args, "--nsFrom="+database.SourceName+".*", "--nsTo="+database.Name+".*")
	}
	return args, nil
}

// clickHousePlan runs fastploy-clickhouse, which talks to ClickHouse over its HTTP interface, so it needs no
// ClickHouse client of a matching version.
func clickHousePlan(credentialDir, toolRoot string, action run.Action, database run.Database) (Plan, error) {
	major, _, err := parseVersion(database.Version)
	if err != nil || major < 24 {
		return Plan{}, fmt.Errorf("unsupported ClickHouse version: %s", database.Version)
	}
	configPath := filepath.Join(credentialDir, "clickhouse.json")
	config, err := json.Marshal(clickhouse.Config{
		URL:      "http://" + net.JoinHostPort(database.Host, strconv.Itoa(database.Port)) + "/",
		User:     database.Username,
		Password: database.Password,
	})
	if err != nil {
		return Plan{}, err
	}
	if err := writeSecret(configPath, config); err != nil {
		return Plan{}, err
	}
	binary := filepath.Join(toolRoot, "clickhouse", "bin", "fastploy-clickhouse")
	verb := "restore"
	if action == run.ActionBackup {
		verb = "dump"
	}
	return Plan{
		Command:       pipeline.Command{Binary: binary, Args: []string{verb, "-config", configPath}},
		ReportCommand: pipeline.Command{Binary: binary, Args: []string{"report", "-config", configPath}},
		SizeCommand:   pipeline.Command{Binary: binary, Args: []string{"size", "-config", configPath}},
		Codec:         pipeline.CodecZstd,
	}, nil
}

func writeSecret(fileName string, contents []byte) error {
	if err := os.WriteFile(fileName, contents, 0o600); err != nil {
		return fmt.Errorf("write protected credential file: %w", err)
	}
	if err := os.Chmod(fileName, 0o600); err != nil {
		return fmt.Errorf("protect credential file: %w", err)
	}
	return nil
}

// dumpIsOnlySQL are the options of the mysql and mariadb clients, which read what a database's users wrote: a dump's
// names, routines and rows. By default some of them also run client commands they find there, or send the server a
// file it asks for, and the runner holds more than the database's own credentials. binary-mode leaves the SQL and its
// DELIMITER.
var dumpIsOnlySQL = []string{"[mysql]", "binary-mode", "local-infile=0"}

func writeMySQLDefaults(credentialDir string, database run.Database, sslLines []string) (string, error) {
	fileName := filepath.Join(credentialDir, "database.cnf")
	lines := []string{
		"[client]",
		"host=\"" + escapeOptionValue(database.Host) + "\"",
		"port=" + strconv.Itoa(database.Port),
		"user=\"" + escapeOptionValue(database.Username) + "\"",
		"password=\"" + escapeOptionValue(database.Password) + "\"",
	}
	lines = append(lines, sslLines...)
	lines = append(lines, dumpIsOnlySQL...)
	if err := writeSecret(fileName, []byte(strings.Join(lines, "\n")+"\n")); err != nil {
		return "", err
	}
	return fileName, nil
}

func parseVersion(version string) (int, int, error) {
	matches := versionPattern.FindStringSubmatch(version)
	if len(matches) == 0 {
		return 0, 0, errors.New("invalid database version")
	}
	major, _ := strconv.Atoi(matches[1])
	minor := 0
	if len(matches) > 2 && matches[2] != "" {
		minor, _ = strconv.Atoi(matches[2])
	}
	return major, minor, nil
}

func escapePgpass(value string) string {
	value = strings.ReplaceAll(value, "\r", "")
	value = strings.ReplaceAll(value, "\n", "")
	value = strings.ReplaceAll(value, "\\", "\\\\")
	return strings.ReplaceAll(value, ":", "\\:")
}

func escapeOptionValue(value string) string {
	value = strings.ReplaceAll(value, "\r", "")
	value = strings.ReplaceAll(value, "\n", "")
	value = strings.ReplaceAll(value, "\\", "\\\\")
	return strings.ReplaceAll(value, "\"", "\\\"")
}

func normalizedPostgreSQLSSLMode(value string) string {
	switch value {
	case "require", "verify-ca", "verify-full":
		return value
	default:
		return "disable"
	}
}

func mysqlSSLLines(value string) []string {
	if value == "require" || value == "verify-ca" || value == "verify-full" {
		return []string{"ssl-mode=REQUIRED"}
	}
	// MySQL 8.4 and 9 sign in with caching_sha2_password, which refuses a plain connection until the server has
	// cached the password. PREFERRED uses the server's TLS without verifying it, so the first sign-in after a
	// restart, and every one into a fresh verification database, works.
	return []string{"ssl-mode=PREFERRED"}
}

func mariaDBSSLLines(value string) []string {
	if value == "require" || value == "verify-ca" || value == "verify-full" {
		return []string{"ssl=1"}
	}
	return []string{"ssl=0"}
}
