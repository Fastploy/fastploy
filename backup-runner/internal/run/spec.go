// SPDX-License-Identifier: Apache-2.0

package run

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/google/uuid"
)

const (
	SpecVersion = 1
	maxSpecSize = 1024 * 1024
)

type Action string

const (
	ActionBackup          Action = "BACKUP"
	ActionRestore         Action = "RESTORE"
	ActionVerify          Action = "VERIFY"
	ActionPhysicalBackup  Action = "PHYSICAL_BACKUP"
	ActionPhysicalRestore Action = "PHYSICAL_RESTORE"
	ActionWALStream       Action = "WAL_STREAM"
)

type Engine string

const (
	EnginePostgreSQL Engine = "POSTGRESQL"
	EngineMySQL      Engine = "MYSQL"
	EngineMariaDB    Engine = "MARIADB"
	EngineMongoDB    Engine = "MONGODB"
	EngineClickHouse Engine = "CLICKHOUSE"
	// EngineVolume backs up a Volume's files, read from a snapshot bound into the task, and restores them into a new
	// Volume bound there.
	EngineVolume Engine = "VOLUME"
)

type Spec struct {
	SourceIdentityFingerprint string           `json:"sourceIdentityFingerprint,omitempty"`
	Version                   int              `json:"version"`
	Action                    Action           `json:"action"`
	Engine                    Engine           `json:"engine"`
	OrganizationID            string           `json:"organizationId"`
	ComputeID                 string           `json:"computeId"`
	EnvironmentID             string           `json:"environmentId"`
	PolicyID                  string           `json:"policyId"`
	RunID                     string           `json:"runId"`
	ArtifactID                string           `json:"artifactId"`
	ObjectKey                 string           `json:"objectKey"`
	RecoveryKey               string           `json:"recoveryKey"`
	Database                  Database         `json:"database"`
	Volume                    *Volume          `json:"volume,omitempty"`
	Dump                      *Dump            `json:"dump,omitempty"`
	Storage                   Storage          `json:"storage"`
	Physical                  *Physical        `json:"physical,omitempty"`
	PhysicalRestore           *PhysicalRestore `json:"physicalRestore,omitempty"`
	WAL                       *WAL             `json:"wal,omitempty"`
}

type Physical struct {
	Type                    string `json:"type"`
	SlotName                string `json:"slotName"`
	ManifestObjectKey       string `json:"manifestObjectKey"`
	ParentArtifactID        string `json:"parentArtifactId,omitempty"`
	ParentManifestObjectKey string `json:"parentManifestObjectKey,omitempty"`
	// WALSlotName is the WAL stream's replication slot, which the backup makes before it starts when it is missing, so
	// the stream keeps every segment from the backup's start on.
	WALSlotName string `json:"walSlotName,omitempty"`
	// ParentStorage reads an incremental backup's parent manifest: the run's own credential writes only its own run's
	// objects, so the parent's are read with a credential that only reads the policy's Backups.
	ParentStorage *Storage `json:"parentStorage,omitempty"`
}

type PhysicalRestore struct {
	Artifacts  []PhysicalRestoreArtifact `json:"artifacts"`
	IncludeWAL bool                      `json:"includeWal,omitempty"`
	// WALObjectPrefix is the WAL of the chain's generation: "<policy>/runs/wal/<generation>".
	WALObjectPrefix    string `json:"walObjectPrefix,omitempty"`
	RecoveryTargetTime string `json:"recoveryTargetTime,omitempty"`
	// SavedVolumePath is, for a restore to the latest data, the database's Volume as it was saved once the restore
	// stopped the database, bound read-only: the restore replays the WAL up to where the database stopped.
	SavedVolumePath string `json:"savedVolumePath,omitempty"`
	// Verify reports on the database it recovers, as a Test restore does, whose Volume is thrown away afterwards.
	Verify bool `json:"verify,omitempty"`
	// OwnerUID and OwnerGID are the database's user, who owns its files and as whom the runner recovers it.
	OwnerUID int `json:"ownerUid"`
	OwnerGID int `json:"ownerGid"`
}

// WAL is a WAL stream's configuration: its replication slot, the policy's WAL root
// ("<policy>/runs/wal"), the generation it streams into (a restore of the database starts the next one), and the file
// its storage credential is read from, which the Agent writes and replaces when the credential rotates.
// UploadIntervalSeconds is how often the segment being written is uploaded as it stands.
type WAL struct {
	SlotName       string `json:"slotName"`
	ObjectPrefix   string `json:"objectPrefix"`
	Generation     int    `json:"generation"`
	CredentialFile string `json:"credentialFile"`

	UploadIntervalSeconds int `json:"uploadIntervalSeconds"`
}

type PhysicalRestoreArtifact struct {
	Type              string `json:"type"`
	ArtifactID        string `json:"artifactId"`
	ObjectKey         string `json:"objectKey"`
	ManifestObjectKey string `json:"manifestObjectKey"`
	Codec             string `json:"codec"`
	TimelineID        string `json:"timelineId"`
	WALEnd            string `json:"walEnd"`
	CompletedAt       string `json:"completedAt"`
}

// Volume is where a run's task has a Volume: for a Volume Backup its snapshot, read-only; for a restore of a Volume
// or of a PostgreSQL base backup the new Volume it writes, which a Test restore's is too; and for a restore or the Test
// restore of a database dump the Volume its database writes, read-only, so the runner sees its room.
type Volume struct {
	Path string `json:"path"`
}

// Dump is what a restore into a running database loads, so the runner finds out whether the database's Volume has the
// room before it empties the database.
type Dump struct {
	// DataBytes is what the database took when the Backup was taken, 0 when that was not recorded.
	DataBytes int64 `json:"dataBytes,omitempty"`
	DumpBytes int64 `json:"dumpBytes"`
	// SavedDumpBytes is the dump of the database as it was saved first, which has to fit too when this one fails. A
	// restore that puts that copy back has none.
	SavedDumpBytes int64 `json:"savedDumpBytes,omitempty"`
	// AnyRoom loads the dump however little room the Volume has: the database is empty already, and its Volume cannot
	// grow.
	AnyRoom bool `json:"anyRoom,omitempty"`
}

// PutsBack says whether the dump is the copy a restore saved first.
func (d Dump) PutsBack() bool { return d.SavedDumpBytes == 0 }

type Database struct {
	Host       string `json:"host"`
	Port       int    `json:"port"`
	Name       string `json:"name"`
	Username   string `json:"username"`
	Password   string `json:"password"`
	Version    string `json:"version"`
	SSLMode    string `json:"sslMode,omitempty"`
	AuthSource string `json:"authSource,omitempty"`
	// SourceName is the database a restored Backup was taken from, when Name is the database it restores into.
	SourceName string `json:"sourceName,omitempty"`
}

type Storage struct {
	Endpoint  string `json:"endpoint"`
	Region    string `json:"region"`
	Bucket    string `json:"bucket"`
	AccessKey string `json:"accessKey"`
	SecretKey string `json:"secretKey"`
	// SessionToken comes with short-lived credentials, such as those of Fastploy Backups.
	SessionToken  string `json:"sessionToken,omitempty"`
	UsePathStyle  bool   `json:"usePathStyle"`
	SkipTLSVerify bool   `json:"skipTlsVerify"`
	StorageClass  string `json:"storageClass,omitempty"`
}

var identifierPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$`)

func Load(fileName string) (Spec, error) {
	file, err := os.Open(fileName)
	if err != nil {
		return Spec{}, fmt.Errorf("open run spec: %w", err)
	}
	defer file.Close()

	decoder := json.NewDecoder(io.LimitReader(file, maxSpecSize))
	decoder.DisallowUnknownFields()
	var input struct {
		Spec
		ComputeID *string `json:"computeId"`
		ClusterID *string `json:"clusterId"`
	}
	if err := decoder.Decode(&input); err != nil {
		return Spec{}, fmt.Errorf("decode run spec: %w", err)
	}
	if input.ComputeID != nil && input.ClusterID != nil && *input.ComputeID != *input.ClusterID {
		return Spec{}, errors.New("computeId and clusterId must match")
	}
	spec := input.Spec
	if input.ComputeID != nil {
		spec.ComputeID = *input.ComputeID
	} else if input.ClusterID != nil {
		spec.ComputeID = *input.ClusterID
	}
	if err := spec.Validate(); err != nil {
		return Spec{}, err
	}
	return spec, nil
}

func (s Spec) Validate() error {
	if s.Version != SpecVersion {
		return fmt.Errorf("unsupported run spec version: %d", s.Version)
	}
	if s.Action != ActionBackup && s.Action != ActionRestore && s.Action != ActionVerify && s.Action != ActionPhysicalBackup && s.Action != ActionPhysicalRestore && s.Action != ActionWALStream {
		return errors.New("unsupported backup action")
	}
	if s.Engine != EnginePostgreSQL && s.Engine != EngineMySQL && s.Engine != EngineMariaDB && s.Engine != EngineMongoDB && s.Engine != EngineClickHouse && s.Engine != EngineVolume {
		return errors.New("unsupported database engine")
	}
	for name, value := range map[string]string{
		"organization ID": s.OrganizationID,
		"compute ID":      s.ComputeID,
		"environment ID":  s.EnvironmentID,
		"policy ID":       s.PolicyID,
		"run ID":          s.RunID,
	} {
		if !identifierPattern.MatchString(value) {
			return fmt.Errorf("invalid %s", name)
		}
	}
	if _, err := uuid.Parse(s.ArtifactID); err != nil {
		return errors.New("invalid artifact ID")
	}
	expectedPrefix := fmt.Sprintf(
		"organizations/%s/backup-policies/%s/runs/",
		s.OrganizationID,
		s.PolicyID,
	)
	if s.Action == ActionWALStream {
		if s.ObjectKey != WALRoot(s.OrganizationID, s.PolicyID) {
			return errors.New("WAL object prefix does not match the Organization and policy")
		}
	} else {
		objectRunID := s.RunID
		if s.Action != ActionBackup {
			candidate := regexp.MustCompile(`^` + regexp.QuoteMeta(expectedPrefix) + `([A-Za-z0-9][A-Za-z0-9_-]{0,127})/artifact\.data$`).FindStringSubmatch(s.ObjectKey)
			if len(candidate) == 2 {
				objectRunID = candidate[1]
			}
		}
		expectedKey := expectedPrefix + objectRunID + "/artifact.data"
		if s.ObjectKey != expectedKey {
			return errors.New("artifact key does not match the Organization, policy, and run")
		}
	}
	if s.RecoveryKey == "" {
		return errors.New("recovery key is required")
	}
	if err := s.validateSource(); err != nil {
		return err
	}
	if err := s.validateStorage(); err != nil {
		return err
	}
	if s.Storage.SkipTLSVerify {
		return errors.New("TLS verification cannot be disabled")
	}
	if err := s.validatePhysical(); err != nil {
		return err
	}
	return nil
}

// validateStorage requires a complete storage connection, except for a WAL stream, which reads its credential from
// the file the Agent keeps fresh and so carries none in its spec.
func (s Spec) validateStorage() error {
	if s.Action == ActionWALStream {
		if s.Storage != (Storage{}) {
			return errors.New("a WAL stream reads its storage credential from its file, not its spec")
		}
		return nil
	}
	if s.Storage.Bucket == "" || s.Storage.AccessKey == "" || s.Storage.SecretKey == "" {
		return errors.New("complete storage connection is required")
	}
	return nil
}

// validateSource requires a Volume's path for the volume engine, which has no database, and a complete database
// connection for the others.
func (s Spec) validateSource() error {
	if s.Engine == EngineVolume {
		// A Test restore of a Volume Backup is a restore into a throwaway Volume.
		if s.Action != ActionBackup && s.Action != ActionRestore {
			return errors.New("a Volume is backed up or restored")
		}
		if s.Volume == nil || !validVolumePath(s.Volume.Path) {
			return errors.New("a Volume's absolute path is required")
		}
		if s.Database != (Database{}) || s.Dump != nil {
			return errors.New("a Volume has no database connection and no dump")
		}
		return nil
	}
	if err := s.validateFilledVolume(); err != nil {
		return err
	}
	if s.Database.Host == "" || s.Database.Port < 1 || s.Database.Port > 65535 || s.Database.Name == "" || s.Database.Username == "" || s.Database.Password == "" || s.Database.Version == "" {
		return errors.New("complete database connection is required")
	}
	return nil
}

// validateFilledVolume requires the Volume a physical restore and a Test restore fill, and with the Volume of a running
// database, which may have none, the dump a restore loads there.
func (s Spec) validateFilledVolume() error {
	if s.Volume != nil && !validVolumePath(s.Volume.Path) {
		return errors.New("a Volume's path is absolute")
	}
	if (s.Dump != nil) != (s.Action == ActionRestore && s.Volume != nil) {
		return errors.New("only a restore into a running database's Volume names the dump it loads")
	}
	if s.Dump != nil && (s.Dump.DumpBytes < 1 || s.Dump.DataBytes < 0 || s.Dump.SavedDumpBytes < 0) {
		return errors.New("a restored dump has a size")
	}
	if s.Action == ActionRestore {
		return nil
	}
	if fills := s.Action == ActionPhysicalRestore || s.Action == ActionVerify; fills != (s.Volume != nil) {
		return errors.New("a physical restore and a Test restore name the Volume they fill, and a Backup of a database does not")
	}
	return nil
}

func (s Spec) validatePhysical() error {
	if s.Action == ActionWALStream {
		if s.Engine != EnginePostgreSQL || s.WAL == nil || s.Physical != nil || s.PhysicalRestore != nil {
			return errors.New("WAL stream requires PostgreSQL WAL configuration")
		}
		if !validSlot(s.WAL.SlotName) {
			return errors.New("invalid WAL replication slot")
		}
		if s.WAL.ObjectPrefix != s.ObjectKey {
			return errors.New("WAL object prefix is invalid")
		}
		if s.WAL.Generation < 1 {
			return errors.New("WAL generation is invalid")
		}
		if !filepath.IsAbs(s.WAL.CredentialFile) || filepath.Clean(s.WAL.CredentialFile) != s.WAL.CredentialFile {
			return errors.New("WAL credential file must be an absolute path")
		}
		if s.WAL.UploadIntervalSeconds < 1 || s.WAL.UploadIntervalSeconds > 3600 {
			return errors.New("WAL upload interval must be 1 second to 1 hour")
		}
		return nil
	}
	if s.WAL != nil {
		return errors.New("WAL configuration is only valid for a WAL stream")
	}
	if s.Action != ActionPhysicalBackup {
		if s.Physical != nil {
			return errors.New("physical configuration is only valid for a physical backup")
		}
		if s.Action != ActionPhysicalRestore && s.PhysicalRestore != nil {
			return errors.New("physical restore configuration is only valid for a physical restore")
		}
		if s.Action == ActionPhysicalRestore {
			return s.validatePhysicalRestore()
		}
		return nil
	}
	if s.Engine != EnginePostgreSQL || s.Physical == nil {
		return errors.New("physical backup requires PostgreSQL physical configuration")
	}
	major := 0
	_, _ = fmt.Sscanf(s.Database.Version, "%d", &major)
	if major < 17 || major > 19 {
		return errors.New("physical backup requires PostgreSQL 17 to 19")
	}
	if !validSlot(s.Physical.SlotName) || (s.Physical.WALSlotName != "" && !validSlot(s.Physical.WALSlotName)) {
		return errors.New("invalid physical backup replication slot")
	}
	if s.Physical.ManifestObjectKey != s.ObjectKey+".pg-manifest" {
		return errors.New("physical backup manifest key does not match the artifact key")
	}
	switch s.Physical.Type {
	case "FULL":
		if s.Physical.ParentArtifactID != "" || s.Physical.ParentManifestObjectKey != "" || s.Physical.ParentStorage != nil {
			return errors.New("full physical backup cannot have a parent")
		}
	case "INCREMENTAL":
		if _, err := uuid.Parse(s.Physical.ParentArtifactID); err != nil {
			return errors.New("incremental physical backup requires a parent artifact")
		}
		expectedPrefix := fmt.Sprintf("organizations/%s/backup-policies/%s/runs/", s.OrganizationID, s.PolicyID)
		if !strings.HasPrefix(s.Physical.ParentManifestObjectKey, expectedPrefix) || !strings.HasSuffix(s.Physical.ParentManifestObjectKey, "/artifact.data.pg-manifest") {
			return errors.New("incremental physical backup parent manifest is outside the policy")
		}
		if parent := s.Physical.ParentStorage; parent == nil || parent.Bucket == "" || parent.AccessKey == "" || parent.SecretKey == "" {
			return errors.New("incremental physical backup requires the storage its parent is read from")
		}
	default:
		return errors.New("unsupported physical backup type")
	}
	return nil
}

func (s Spec) validatePhysicalRestore() error {
	if s.Engine != EnginePostgreSQL || s.PhysicalRestore == nil || len(s.PhysicalRestore.Artifacts) == 0 {
		return errors.New("physical restore requires a PostgreSQL artifact chain")
	}
	if s.PhysicalRestore.OwnerUID < 1 || s.PhysicalRestore.OwnerGID < 0 {
		return errors.New("a physical restore needs the database's user, which is not root")
	}
	expectedPrefix := fmt.Sprintf("organizations/%s/backup-policies/%s/runs/", s.OrganizationID, s.PolicyID)
	for index, artifact := range s.PhysicalRestore.Artifacts {
		if _, err := uuid.Parse(artifact.ArtifactID); err != nil {
			return errors.New("physical restore chain contains an invalid artifact ID")
		}
		if !strings.HasPrefix(artifact.ObjectKey, expectedPrefix) || !strings.HasSuffix(artifact.ObjectKey, "/artifact.data") {
			return errors.New("physical restore chain contains an artifact outside the policy")
		}
		if artifact.ManifestObjectKey != artifact.ObjectKey+".pg-manifest" {
			return errors.New("physical restore chain contains an invalid manifest key")
		}
		if artifact.Codec != "ZSTD" && artifact.Codec != "NONE" {
			return errors.New("physical restore chain contains an unsupported codec")
		}
		if (index == 0 && artifact.Type != "FULL") || (index > 0 && artifact.Type != "INCREMENTAL") {
			return errors.New("physical restore chain must start with FULL and continue with INCREMENTAL artifacts")
		}
		if _, err := time.Parse(time.RFC3339, artifact.CompletedAt); err != nil {
			return errors.New("physical restore chain contains an invalid completion time")
		}
	}
	last := s.PhysicalRestore.Artifacts[len(s.PhysicalRestore.Artifacts)-1]
	if last.ArtifactID != s.ArtifactID || last.ObjectKey != s.ObjectKey {
		return errors.New("physical restore target does not match the chain tip")
	}
	if s.PhysicalRestore.IncludeWAL {
		walGeneration := regexp.MustCompile(`^` + regexp.QuoteMeta(WALRoot(s.OrganizationID, s.PolicyID)) + `/[1-9][0-9]{0,8}$`)
		if !walGeneration.MatchString(s.PhysicalRestore.WALObjectPrefix) {
			return errors.New("physical restore WAL prefix is outside the policy")
		}
		if s.PhysicalRestore.RecoveryTargetTime != "" {
			target, err := time.Parse(time.RFC3339, s.PhysicalRestore.RecoveryTargetTime)
			if err != nil {
				return errors.New("physical restore recovery target time is invalid")
			}
			completed, _ := time.Parse(time.RFC3339, last.CompletedAt)
			if target.Before(completed) {
				return errors.New("physical restore target predates the selected recovery point")
			}
		}
		if !regexp.MustCompile(`^\d+$`).MatchString(last.TimelineID) || !regexp.MustCompile(`^[0-9A-F]+/[0-9A-F]+$`).MatchString(last.WALEnd) {
			return errors.New("physical restore chain tip WAL coordinates are invalid")
		}
	}
	if !s.PhysicalRestore.IncludeWAL && (s.PhysicalRestore.WALObjectPrefix != "" || s.PhysicalRestore.RecoveryTargetTime != "") {
		return errors.New("physical restore WAL settings require WAL replay")
	}
	return s.validateSavedVolume()
}

// validateSavedVolume allows the saved Volume only to a restore into a Volume that replays the WAL to its end.
func (s Spec) validateSavedVolume() error {
	saved := s.PhysicalRestore.SavedVolumePath
	if saved == "" {
		return nil
	}
	if !s.PhysicalRestore.IncludeWAL || s.PhysicalRestore.RecoveryTargetTime != "" || s.PhysicalRestore.Verify {
		return errors.New("only a restore to the latest data reads the saved Volume")
	}
	if !validVolumePath(saved) || saved == s.Volume.Path {
		return errors.New("the saved Volume needs an absolute path of its own")
	}
	return nil
}

func validVolumePath(path string) bool {
	return filepath.IsAbs(path) && filepath.Clean(path) == path && path != "/"
}

func validSlot(name string) bool {
	return identifierPattern.MatchString(name) && len(name) <= 63
}

// WALRoot is where a policy's WAL lives, one folder per generation below it.
func WALRoot(organizationID, policyID string) string {
	return fmt.Sprintf("organizations/%s/backup-policies/%s/runs/wal", organizationID, policyID)
}

func (s Spec) ArtifactUUID() uuid.UUID {
	return uuid.MustParse(s.ArtifactID)
}
