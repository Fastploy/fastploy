// SPDX-License-Identifier: Apache-2.0

package run_test

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/fastploy/fastploy/backup-runner/internal/run"
)

func TestLoadAcceptsControlPlaneComputeSpec(t *testing.T) {
	t.Parallel()

	const payload = `{
		"version": 1,
		"action": "BACKUP",
		"engine": "POSTGRESQL",
		"organizationId": "org-a",
		"computeId": "compute-a",
		"environmentId": "environment-a",
		"policyId": "policy-a",
		"runId": "run-a",
		"artifactId": "89f1d4fc-7ce9-45f0-9e21-2ee9609a7d42",
		"objectKey": "organizations/org-a/backup-policies/policy-a/runs/run-a/artifact.data",
		"recoveryKey": "organization-recovery-key",
		"database": {
			"host": "postgres", "port": 5432, "name": "app", "username": "backup",
			"password": "secret", "version": "18", "sslMode": "require"
		},
		"storage": {
			"endpoint": "https://storage.example.com", "region": "auto", "bucket": "backups",
			"accessKey": "key", "secretKey": "secret", "usePathStyle": true, "skipTlsVerify": false
		}
	}`
	for _, engine := range []string{"POSTGRESQL", "MYSQL", "MARIADB", "MONGODB", "CLICKHOUSE"} {
		fileName := filepath.Join(t.TempDir(), "run-spec.json")
		contents := strings.Replace(payload, `"POSTGRESQL"`, `"`+engine+`"`, 1)
		if err := os.WriteFile(fileName, []byte(contents), 0o600); err != nil {
			t.Fatal(err)
		}
		spec, err := run.Load(fileName)
		if err != nil {
			t.Fatalf("control-plane %s run spec was rejected: %v", engine, err)
		}
		if spec.ComputeID != "compute-a" || string(spec.Engine) != engine {
			t.Fatalf("compute ID = %q and engine %q, want compute-a and %s", spec.ComputeID, spec.Engine, engine)
		}
	}
}

func TestLoadSupportsLegacyClusterID(t *testing.T) {
	t.Parallel()

	const legacyPayload = `{
		"version": 1, "action": "BACKUP", "engine": "POSTGRESQL",
		"organizationId": "org-a", "clusterId": "compute-a",
		"environmentId": "environment-a", "policyId": "policy-a", "runId": "run-a",
		"artifactId": "89f1d4fc-7ce9-45f0-9e21-2ee9609a7d42",
		"objectKey": "organizations/org-a/backup-policies/policy-a/runs/run-a/artifact.data",
		"recoveryKey": "organization-recovery-key",
		"database": {
			"host": "db.internal", "port": 5432, "name": "app", "username": "app", "password": "secret", "version": "18"
		},
		"storage": {
			"endpoint": "https://storage.example.com", "region": "auto", "bucket": "backups",
			"accessKey": "key", "secretKey": "secret", "usePathStyle": true, "skipTlsVerify": false
		}
	}`
	for _, test := range []struct {
		name      string
		payload   string
		wantError string
	}{
		{name: "legacy", payload: legacyPayload},
		{name: "matching IDs", payload: strings.Replace(legacyPayload, `"clusterId": "compute-a"`, `"clusterId": "compute-a", "computeId": "compute-a"`, 1)},
		{name: "conflicting IDs", payload: strings.Replace(legacyPayload, `"clusterId": "compute-a"`, `"clusterId": "compute-a", "computeId": "compute-b"`, 1), wantError: "computeId and clusterId must match"},
		{name: "empty current ID conflicts", payload: strings.Replace(legacyPayload, `"clusterId": "compute-a"`, `"clusterId": "compute-a", "computeId": ""`, 1), wantError: "computeId and clusterId must match"},
		{name: "unknown field", payload: strings.Replace(legacyPayload, `"clusterId": "compute-a"`, `"clusterId": "compute-a", "unexpected": true`, 1), wantError: `json: unknown field "unexpected"`},
		{name: "unknown nested field", payload: strings.Replace(legacyPayload, `"bucket": "backups"`, `"bucket": "backups", "unexpected": true`, 1), wantError: `json: unknown field "unexpected"`},
	} {
		t.Run(test.name, func(t *testing.T) {
			t.Parallel()
			fileName := filepath.Join(t.TempDir(), "run-spec.json")
			if err := os.WriteFile(fileName, []byte(test.payload), 0o600); err != nil {
				t.Fatal(err)
			}
			spec, err := run.Load(fileName)
			if test.wantError != "" {
				if err == nil || !strings.Contains(err.Error(), test.wantError) {
					t.Fatalf("error = %v, want %q", err, test.wantError)
				}
				return
			}
			if err != nil {
				t.Fatalf("legacy run spec was rejected: %v", err)
			}
			if spec.ComputeID != "compute-a" {
				t.Fatalf("compute ID = %q, want compute-a", spec.ComputeID)
			}
		})
	}
}

func TestSpecRejectsAnArtifactOutsideItsOrganizationPolicyAndRunPrefix(t *testing.T) {
	t.Parallel()

	spec := validSpec()
	spec.ObjectKey = "organizations/org-b/backup-policies/policy-a/runs/run-a/artifact.data"
	if err := spec.Validate(); err == nil {
		t.Fatal("cross-Organization artifact key was accepted")
	}
}

func TestRestoreAcceptsAnArtifactFromTheSourceBackupRun(t *testing.T) {
	t.Parallel()

	spec := validSpec()
	spec.Action = run.ActionRestore
	spec.RunID = "restore-run-a"
	if err := spec.Validate(); err != nil {
		t.Fatalf("restore source artifact was rejected: %v", err)
	}
}

func TestRestoreRejectsAnArtifactFromAnotherPolicy(t *testing.T) {
	t.Parallel()

	spec := validSpec()
	spec.Action = run.ActionRestore
	spec.RunID = "restore-run-a"
	spec.ObjectKey = "organizations/org-a/backup-policies/policy-b/runs/run-a/artifact.data"
	if err := spec.Validate(); err == nil {
		t.Fatal("cross-policy restore artifact was accepted")
	}
}

func TestVerifyRequiresDisposableDatabaseCredentials(t *testing.T) {
	t.Parallel()

	spec := validSpec()
	spec.Action = run.ActionVerify
	spec.RunID = "verification-a"
	spec.Database = run.Database{}
	if err := spec.Validate(); err == nil {
		t.Fatal("verification without disposable database credentials was accepted")
	}
}

func TestATestRestoreNamesTheVolumeItsDatabaseFills(t *testing.T) {
	t.Parallel()
	spec := validSpec()
	spec.Action = run.ActionVerify
	spec.RunID = "verification-a"
	if err := spec.Validate(); err == nil {
		t.Fatal("a Test restore without a Volume was accepted")
	}
	spec.Volume = &run.Volume{Path: "/restore"}
	if err := spec.Validate(); err != nil {
		t.Fatalf("a Test restore was refused: %v", err)
	}
}

func TestARestoreNamesItsDumpWithTheVolumeOfTheDatabase(t *testing.T) {
	t.Parallel()
	volume := &run.Volume{Path: "/fastploy/volume"}
	for name, test := range map[string]struct {
		action run.Action
		volume *run.Volume
		dump   *run.Dump
		valid  bool
	}{
		"a database without a Volume":    {run.ActionRestore, nil, nil, true},
		"a dump and its saved copy":      {run.ActionRestore, volume, &run.Dump{DataBytes: 2, DumpBytes: 1, SavedDumpBytes: 1}, true},
		"a saved copy that goes back":    {run.ActionRestore, volume, &run.Dump{DumpBytes: 1, AnyRoom: true}, true},
		"a Volume without a dump":        {run.ActionRestore, volume, nil, false},
		"a dump without a Volume":        {run.ActionRestore, nil, &run.Dump{DumpBytes: 1}, false},
		"a dump without a size":          {run.ActionRestore, volume, &run.Dump{DataBytes: 1}, false},
		"a relative path":                {run.ActionRestore, &run.Volume{Path: "volume"}, &run.Dump{DumpBytes: 1}, false},
		"a Test restore that has a dump": {run.ActionVerify, volume, &run.Dump{DumpBytes: 1}, false},
		"a Backup that names a Volume":   {run.ActionBackup, volume, nil, false},
	} {
		spec := validSpec()
		spec.Action, spec.Volume, spec.Dump = test.action, test.volume, test.dump
		if err := spec.Validate(); (err == nil) != test.valid {
			t.Errorf("%s: %v", name, err)
		}
	}
}

func TestPhysicalIncrementalRequiresParentFromSamePolicy(t *testing.T) {
	t.Parallel()
	spec := validSpec()
	spec.Action = run.ActionPhysicalBackup
	spec.Physical = &run.Physical{
		Type: "INCREMENTAL", SlotName: "fp_base_policy_a", ManifestObjectKey: spec.ObjectKey + ".pg-manifest",
		ParentArtifactID:        "371ba203-35f0-401f-b944-41b37ea1849c",
		ParentManifestObjectKey: "organizations/org-a/backup-policies/policy-a/runs/parent-run/artifact.data.pg-manifest",
	}
	if err := spec.Validate(); err == nil {
		t.Fatal("an incremental without the storage its parent is read from was accepted")
	}
	parent := spec.Storage
	spec.Physical.ParentStorage = &parent
	if err := spec.Validate(); err != nil {
		t.Fatalf("valid incremental was rejected: %v", err)
	}
	spec.Physical.ParentManifestObjectKey = "organizations/org-b/backup-policies/policy-a/runs/parent-run/artifact.data.pg-manifest"
	if err := spec.Validate(); err == nil {
		t.Fatal("cross-Organization parent manifest was accepted")
	}
}

func TestPhysicalBackupRejectsUnsupportedPostgreSQLVersion(t *testing.T) {
	t.Parallel()
	spec := validSpec()
	spec.Action = run.ActionPhysicalBackup
	spec.Database.Version = "16"
	spec.Physical = &run.Physical{Type: "FULL", SlotName: "fp_base_policy_a", ManifestObjectKey: spec.ObjectKey + ".pg-manifest"}
	if err := spec.Validate(); err == nil {
		t.Fatal("PostgreSQL 16 physical backup was accepted")
	}
}

func TestPhysicalRestoreRequiresAuthenticatedWALSettings(t *testing.T) {
	t.Parallel()
	spec := validSpec()
	spec.Action = run.ActionPhysicalRestore
	spec.RunID = "restore-a"
	spec.PhysicalRestore = &run.PhysicalRestore{Artifacts: []run.PhysicalRestoreArtifact{{
		Type: "FULL", ArtifactID: spec.ArtifactID, ObjectKey: spec.ObjectKey,
		ManifestObjectKey: spec.ObjectKey + ".pg-manifest", Codec: "ZSTD",
		TimelineID: "1", WALEnd: "0/3000020", CompletedAt: time.Now().UTC().Format(time.RFC3339),
	}}, IncludeWAL: true, OwnerUID: 70, OwnerGID: 70}
	spec.Volume = &run.Volume{Path: "/restore"}
	if err := spec.Validate(); err == nil {
		t.Fatal("physical restore without policy WAL prefix was accepted")
	}
	spec.PhysicalRestore.WALObjectPrefix = "organizations/org-a/backup-policies/policy-a/runs/wal"
	if err := spec.Validate(); err == nil {
		t.Fatal("physical restore from the WAL root without a generation was accepted")
	}
	spec.PhysicalRestore.WALObjectPrefix = "organizations/org-a/backup-policies/policy-a/runs/wal/2"
	if err := spec.Validate(); err != nil {
		t.Fatalf("valid physical WAL restore was rejected: %v", err)
	}
	for name, change := range map[string]func(*run.Spec){
		"no Volume":                  func(spec *run.Spec) { spec.Volume = nil },
		"a Test restore's no Volume": func(spec *run.Spec) { spec.Volume, spec.PhysicalRestore.Verify = nil, true },
		"the root user":              func(spec *run.Spec) { spec.PhysicalRestore.OwnerUID = 0 },
		"a relative Volume path":     func(spec *run.Spec) { spec.Volume = &run.Volume{Path: "restore"} },
		"a Volume for a logical one": func(spec *run.Spec) { spec.Action, spec.PhysicalRestore = run.ActionRestore, nil },
	} {
		changed := spec
		restore := *spec.PhysicalRestore
		changed.PhysicalRestore = &restore
		change(&changed)
		if err := changed.Validate(); err == nil {
			t.Fatalf("a physical restore with %s was accepted", name)
		}
	}
	spec.PhysicalRestore.Verify = true
	if err := spec.Validate(); err != nil {
		t.Fatalf("a physical Test restore was refused: %v", err)
	}
}

func TestOnlyARestoreToTheLatestDataReadsTheSavedVolume(t *testing.T) {
	t.Parallel()
	spec := validSpec()
	spec.Action = run.ActionPhysicalRestore
	spec.RunID = "restore-a"
	spec.PhysicalRestore = &run.PhysicalRestore{Artifacts: []run.PhysicalRestoreArtifact{{
		Type: "FULL", ArtifactID: spec.ArtifactID, ObjectKey: spec.ObjectKey,
		ManifestObjectKey: spec.ObjectKey + ".pg-manifest", Codec: "ZSTD",
		TimelineID: "1", WALEnd: "0/3000020", CompletedAt: time.Now().UTC().Format(time.RFC3339),
	}}, IncludeWAL: true, WALObjectPrefix: "organizations/org-a/backup-policies/policy-a/runs/wal/2",
		SavedVolumePath: "/saved", OwnerUID: 70, OwnerGID: 70}
	spec.Volume = &run.Volume{Path: "/restore"}
	if err := spec.Validate(); err != nil {
		t.Fatalf("a restore to the latest data was refused: %v", err)
	}
	for name, change := range map[string]func(*run.Spec){
		"a recovery target": func(spec *run.Spec) {
			spec.PhysicalRestore.RecoveryTargetTime = time.Now().UTC().Format(time.RFC3339)
		},
		"no WAL": func(spec *run.Spec) {
			spec.PhysicalRestore.IncludeWAL, spec.PhysicalRestore.WALObjectPrefix = false, ""
		},
		"a Test restore":      func(spec *run.Spec) { spec.PhysicalRestore.Verify = true },
		"the restored Volume": func(spec *run.Spec) { spec.PhysicalRestore.SavedVolumePath = "/restore" },
		"a relative path":     func(spec *run.Spec) { spec.PhysicalRestore.SavedVolumePath = "saved" },
		"an unclean path":     func(spec *run.Spec) { spec.PhysicalRestore.SavedVolumePath = "/saved/../etc" },
	} {
		changed := spec
		restore := *spec.PhysicalRestore
		changed.PhysicalRestore = &restore
		change(&changed)
		if err := changed.Validate(); err == nil {
			t.Fatalf("a saved Volume with %s was accepted", name)
		}
	}
}

func TestAWALStreamReadsItsCredentialFromAFile(t *testing.T) {
	t.Parallel()
	stream := validSpec()
	stream.Action, stream.Storage = run.ActionWALStream, run.Storage{}
	stream.ObjectKey = run.WALRoot("org-a", "policy-a")
	stream.WAL = &run.WAL{
		SlotName: "fp_wal_policy_a", ObjectPrefix: stream.ObjectKey, Generation: 1,
		CredentialFile: "/run/fastploy/storage/credential.json", UploadIntervalSeconds: 60,
	}
	if err := stream.Validate(); err != nil {
		t.Fatalf("a WAL stream was refused: %v", err)
	}
	for name, change := range map[string]func(*run.Spec){
		"a storage key":     func(spec *run.Spec) { spec.Storage = validSpec().Storage },
		"no generation":     func(spec *run.Spec) { spec.WAL.Generation = 0 },
		"no interval":       func(spec *run.Spec) { spec.WAL.UploadIntervalSeconds = 0 },
		"a relative file":   func(spec *run.Spec) { spec.WAL.CredentialFile = "credential.json" },
		"another prefix":    func(spec *run.Spec) { spec.WAL.ObjectPrefix = run.WALRoot("org-a", "policy-b") },
		"another policy":    func(spec *run.Spec) { spec.ObjectKey = run.WALRoot("org-a", "policy-b") },
		"an invalid slot":   func(spec *run.Spec) { spec.WAL.SlotName = "fp wal" },
		"a physical backup": func(spec *run.Spec) { spec.Physical = &run.Physical{Type: "FULL"} },
	} {
		spec := stream
		walCopy := *stream.WAL
		spec.WAL = &walCopy
		change(&spec)
		if err := spec.Validate(); err == nil {
			t.Fatalf("a WAL stream with %s was accepted", name)
		}
	}
}

func TestAPhysicalBackupNeedsItsOwnSlot(t *testing.T) {
	t.Parallel()
	spec := validSpec()
	spec.Action = run.ActionPhysicalBackup
	spec.Physical = &run.Physical{Type: "FULL", ManifestObjectKey: spec.ObjectKey + ".pg-manifest", WALSlotName: "fp_wal_policy_a"}
	if err := spec.Validate(); err == nil {
		t.Fatal("a physical backup without its own slot was accepted")
	}
	spec.Physical.SlotName = "fp_base_policy_a"
	if err := spec.Validate(); err != nil {
		t.Fatalf("a physical backup that keeps the WAL stream's slot was refused: %v", err)
	}
	spec.Database.Version = "19"
	if err := spec.Validate(); err != nil {
		t.Fatalf("a PostgreSQL 19 physical backup was refused: %v", err)
	}
}

func validSpec() run.Spec {
	return run.Spec{
		Version:        1,
		Action:         run.ActionBackup,
		Engine:         run.EnginePostgreSQL,
		OrganizationID: "org-a",
		ComputeID:      "compute-a",
		EnvironmentID:  "environment-a",
		PolicyID:       "policy-a",
		RunID:          "run-a",
		ArtifactID:     "89f1d4fc-7ce9-45f0-9e21-2ee9609a7d42",
		ObjectKey:      "organizations/org-a/backup-policies/policy-a/runs/run-a/artifact.data",
		RecoveryKey:    "organization-recovery-key",
		Database: run.Database{
			Host: "postgres", Port: 5432, Name: "app", Username: "backup", Password: "secret", Version: "18",
		},
		Storage: run.Storage{
			Endpoint: "https://example.r2.cloudflarestorage.com", Region: "auto", Bucket: "backups", AccessKey: "key", SecretKey: "secret",
		},
	}
}

func TestAVolumeSpecNamesItsPathAndNoDatabase(t *testing.T) {
	t.Parallel()

	volume := validSpec()
	volume.Engine, volume.Database, volume.Volume = run.EngineVolume, run.Database{}, &run.Volume{Path: "/data"}
	if err := volume.Validate(); err != nil {
		t.Fatalf("a Volume Backup was refused: %v", err)
	}
	for name, change := range map[string]func(*run.Spec){
		"a database":        func(spec *run.Spec) { spec.Database = validSpec().Database },
		"no path":           func(spec *run.Spec) { spec.Volume = nil },
		"a relative path":   func(spec *run.Spec) { spec.Volume = &run.Volume{Path: "data"} },
		"the root":          func(spec *run.Spec) { spec.Volume = &run.Volume{Path: "/"} },
		"a physical Backup": func(spec *run.Spec) { spec.Action = run.ActionPhysicalBackup },
		"a verification":    func(spec *run.Spec) { spec.Action = run.ActionVerify },
	} {
		spec := volume
		change(&spec)
		if err := spec.Validate(); err == nil {
			t.Errorf("%s was accepted", name)
		}
	}
	database := validSpec()
	database.Volume = &run.Volume{Path: "/data"}
	if err := database.Validate(); err == nil {
		t.Error("a database Backup with a Volume path was accepted")
	}
}
