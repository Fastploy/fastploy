// SPDX-License-Identifier: Apache-2.0

package physicalpostgres

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/fastploy/fastploy/backup-runner/internal/run"
)

// recoverWith recovers a data directory with a stand-in for PostgreSQL, which runs the shell script during in that
// directory and then reports itself ready. It answers the arguments PostgreSQL got, one on each line.
func recoverWith(t *testing.T, dataDir, during string) (string, error) {
	t.Helper()
	binDir := t.TempDir()
	script := "#!/bin/sh\nprintf '%s\\n' \"$@\" > '" + binDir + "/arguments'\ncd '" + dataDir + "'\n" + during + `
trap 'kill $!; echo "LOG:  database system is shut down"; exit 0' INT
sleep 60 >/dev/null 2>&1 &
echo "LOG:  database system is ready to accept connections"
wait
`
	if err := os.WriteFile(filepath.Join(binDir, "postgres"), []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	recovery := newRecovery(binDir, dataDir, t.TempDir(), run.Spec{PhysicalRestore: &run.PhysicalRestore{
		OwnerUID: os.Getuid(), OwnerGID: os.Getgid(),
	}})
	_, err := recovery.run(context.Background(), nil, nil)
	arguments, readErr := os.ReadFile(filepath.Join(binDir, "arguments"))
	if readErr != nil {
		t.Fatal(readErr)
	}
	return string(arguments), err
}

func armedDataDir(t *testing.T) string {
	t.Helper()
	dataDir := filepath.Join(t.TempDir(), "data")
	if err := os.Mkdir(dataDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := armRecovery(dataDir, "/volume/.fastploy-wal", nil); err != nil {
		t.Fatal(err)
	}
	return dataDir
}

func TestARecoveryUsesNoLibraryOrCommandOfTheDatabasesConfiguration(t *testing.T) {
	dataDir := armedDataDir(t)
	arguments, err := recoverWith(t, dataDir, "")
	if err != nil {
		t.Fatal(err)
	}
	for _, setting := range []string{"shared_preload_libraries", "session_preload_libraries", "local_preload_libraries",
		"archive_cleanup_command", "recovery_end_command"} {
		if !strings.Contains(arguments, "-c\n"+setting+"=\n") {
			t.Errorf("the recovery leaves %s to the database's configuration", setting)
		}
	}
	if _, err := os.Lstat(filepath.Join(dataDir, "recovery.signal")); !os.IsNotExist(err) {
		t.Fatalf("the recovered database is still armed: %v", err)
	}
}

func TestDisarmingARecoveryChangesNoFileOutsideTheVolume(t *testing.T) {
	outside := filepath.Join(t.TempDir(), "other.conf")
	const contents = "recovery_target = 'kept'\n"
	if err := os.WriteFile(outside, []byte(contents), 0o600); err != nil {
		t.Fatal(err)
	}
	_, err := recoverWith(t, armedDataDir(t), "rm postgresql.auto.conf\nln -s '"+outside+"' postgresql.auto.conf")
	if err == nil {
		t.Error("the restore must refuse a configuration outside its Volume")
	}
	if body, _ := os.ReadFile(outside); string(body) != contents {
		t.Fatalf("the restore rewrote a file outside its Volume: %q", body)
	}
}
