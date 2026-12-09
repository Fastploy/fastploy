package runtime

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"os"
	"path/filepath"
	"regexp"
	"time"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

// walPolicy is a WAL stream's policy ID, which names its spool.
var walPolicy = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)

// walSpoolKeep is how long the spool of a WAL stream the document no longer names is kept while it still holds WAL
// the stream did not upload: long enough for the control plane to start the stream again after a move or a restore,
// short enough not to fill the Server.
const walSpoolKeep = 7 * 24 * time.Hour

// WALStreams gives each PostgreSQL WAL stream on this Server its spool, a directory per Continuous
// PostgreSQL policy that outlives its container, and its storage credential, opened into the container's tmpfs and
// written again each time the control plane renews it, so the stream goes on without a restart and loses no WAL. A
// stream whose credential has not arrived, or expired, keeps its WAL in its spool until a fresh one comes.
type WALStreams struct {
	// Spool is where each policy's spool is kept: Spool/<policy>.
	Spool       string
	Credentials *Credentials
	Now         func() time.Time
}

// SystemWALSpool is the running Server's spool directory.
const SystemWALSpool = "/var/lib/fastploy/wal"

// walCredentialFile is the credential as the backup runner reads it (backup-runner physicalpostgres.WALCredential).
type walCredentialFile struct {
	Bucket          string     `json:"bucket"`
	Endpoint        string     `json:"endpoint"`
	Region          string     `json:"region"`
	PathStyle       bool       `json:"pathStyle"`
	Prefix          string     `json:"prefix"`
	AccessKeyID     string     `json:"accessKeyId"`
	SecretAccessKey string     `json:"secretAccessKey"`
	SessionToken    string     `json:"sessionToken"`
	ExpiresAt       *time.Time `json:"expiresAt"`
}

func (w *WALStreams) spool(policy string) string { return filepath.Join(w.Spool, policy) }

// credentialDirectory is where a stream's credential is written, beside its variables on tmpfs.
func credentialDirectory(secrets Secrets, id string) string {
	return filepath.Join(secrets.container(id), "storage")
}

// Mounts makes the stream's spool, owned by its container's user, writes its current credential and whether it
// drains, and answers the mounts that bind both: the spool writable, the credential's directory read-only.
func (w *WALStreams) Mounts(secrets Secrets, id string, stream v1.WALStream, user *v1.ContainerUser,
	draining bool) ([]Mount, error) {
	if w == nil || w.Spool == "" {
		return nil, errors.New("this Agent runs no WAL streams")
	}
	spool := w.spool(stream.Policy)
	if err := os.MkdirAll(spool, 0o700); err != nil {
		return nil, fmt.Errorf("the WAL spool: %w", err)
	}
	if user != nil && os.Geteuid() == 0 {
		if err := chownTree(spool, user.UID, user.GID); err != nil {
			return nil, fmt.Errorf("the WAL spool: %w", err)
		}
	}
	if err := secrets.ready(); err != nil {
		return nil, err
	}
	directory := credentialDirectory(secrets, id)
	if err := os.MkdirAll(directory, 0o755); err != nil {
		return nil, err
	}
	if _, err := w.Refresh(secrets, id, stream, user); err != nil {
		return nil, err
	}
	if err := markDraining(secrets, id, draining); err != nil {
		return nil, err
	}
	if _, err := os.Stat(filepath.Join(directory, filepath.Base(v1.WALCredentialPath))); err != nil {
		slog.Warn("a WAL stream starts without a usable storage credential; it keeps its WAL until one arrives",
			"replica", id, "policy", stream.Policy)
	}
	return []Mount{
		{Source: spool, Destination: v1.WALSpoolPath, Volume: true},
		{Source: directory, Destination: filepath.Dir(v1.WALCredentialPath), ReadOnly: true},
	}, nil
}

// Refresh writes the stream's credential when it differs from the one written, and answers whether it wrote one. A
// credential that is missing or expired leaves the file as it is: the stream sees the expiry in it and keeps its WAL
// until the control plane sends a fresh one.
func (w *WALStreams) Refresh(secrets Secrets, id string, stream v1.WALStream, user *v1.ContainerUser) (bool, error) {
	if w.Credentials == nil {
		return false, errors.New("this Agent keeps no storage credentials")
	}
	directory := credentialDirectory(secrets, id)
	if _, err := os.Stat(directory); err != nil {
		// The container is being made again: Mounts writes its credential.
		return false, nil
	}
	credential, err := w.Credentials.Credential(v1.StorageConsumerWAL, stream.Policy)
	if err != nil {
		return false, nil
	}
	file := walCredentialFile{Bucket: credential.Bucket, Endpoint: credential.Endpoint, Region: credential.Region,
		PathStyle: credential.PathStyle, Prefix: credential.Prefix, AccessKeyID: credential.Key.AccessKeyID,
		SecretAccessKey: credential.Key.SecretAccessKey}
	if credential.Key.SessionToken != nil {
		file.SessionToken = *credential.Key.SessionToken
	}
	if !credential.ExpiresAt.IsZero() {
		file.ExpiresAt = &credential.ExpiresAt
	}
	content, err := json.Marshal(file)
	if err != nil {
		return false, err
	}
	path := filepath.Join(directory, filepath.Base(v1.WALCredentialPath))
	if current, err := os.ReadFile(path); err == nil && bytes.Equal(current, content) {
		return false, nil
	}
	temporary := filepath.Join(directory, ".credential.json")
	if err := writeOwned(temporary, content, 0o400, user); err != nil {
		return false, fmt.Errorf("the WAL stream's credential: %w", err)
	}
	return true, os.Rename(temporary, path)
}

// markDraining keeps the empty file at v1.WALDrainingPath while the stream drains, and none otherwise. A container
// being made again gets it from Mounts.
func markDraining(secrets Secrets, id string, draining bool) error {
	directory := credentialDirectory(secrets, id)
	if _, err := os.Stat(directory); err != nil {
		return nil
	}
	path := filepath.Join(directory, filepath.Base(v1.WALDrainingPath))
	if !draining {
		if err := os.Remove(path); err != nil && !errors.Is(err, fs.ErrNotExist) {
			return fmt.Errorf("the WAL stream's drain: %w", err)
		}
		return nil
	}
	if _, err := os.Stat(path); err == nil {
		return nil
	}
	if err := os.WriteFile(path, nil, 0o444); err != nil {
		return fmt.Errorf("the WAL stream's drain: %w", err)
	}
	return nil
}

// Collect removes the spools no WAL stream of the document names (streams, by policy): at once when they hold no
// WAL, else once nothing was written to them for walSpoolKeep.
func (w *WALStreams) Collect(streams map[string]bool) {
	if w == nil || w.Spool == "" {
		return
	}
	entries, err := os.ReadDir(w.Spool)
	if err != nil {
		return
	}
	now := time.Now
	if w.Now != nil {
		now = w.Now
	}
	for _, entry := range entries {
		if !entry.IsDir() || streams[entry.Name()] {
			continue
		}
		spool := w.spool(entry.Name())
		holds, newest := spoolContent(spool)
		if holds && now().Sub(newest) < walSpoolKeep {
			continue
		}
		if err := os.RemoveAll(spool); err != nil {
			slog.Warn("a WAL spool no stream uses was not removed", "spool", spool, "error", err)
			continue
		}
		if holds {
			slog.Warn("the WAL a stream never uploaded was removed after a week without its stream", "spool", spool)
		}
	}
}

// spoolContent says whether a spool holds WAL (a segment, a partial one or a timeline history) and when it was last
// written.
func spoolContent(spool string) (bool, time.Time) {
	holds := false
	var newest time.Time
	_ = filepath.WalkDir(spool, func(path string, entry fs.DirEntry, err error) error {
		if err != nil || entry.IsDir() {
			return nil
		}
		info, err := entry.Info()
		if err != nil {
			return nil
		}
		if info.ModTime().After(newest) {
			newest = info.ModTime()
		}
		if walFile.MatchString(entry.Name()) {
			holds = true
		}
		return nil
	})
	return holds, newest
}

var walFile = regexp.MustCompile(`^(?:[0-9A-F]{24}(?:\.partial)?|[0-9A-F]{8}\.history)$`)

func chownTree(root string, uid, gid int) error {
	return filepath.WalkDir(root, func(path string, _ fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		return os.Lchown(path, uid, gid)
	})
}

// markDraining tells a running WAL stream whether its Replica drains.
func (s *supervisor) markDraining(replica v1.Replica) {
	if err := markDraining(s.r.Secrets, s.id, replica.State == v1.ReplicaDrain); err != nil && s.ctx.Err() == nil {
		slog.Warn("a WAL stream was not told whether it drains", "replica", s.id, "error", err)
	}
}

// keepWALCredential writes the stream's credential again each time a storage credentials document arrives, and every
// minute besides, with whether it drains, until ctx ends.
func (s *supervisor) keepWALCredential(ctx context.Context) {
	ticker := time.NewTicker(time.Minute)
	defer ticker.Stop()
	for {
		arrived := s.r.WAL.Credentials.Arrived()
		replica := s.current()
		if replica.WALStream != nil {
			written, err := s.r.WAL.Refresh(s.r.Secrets, s.id, *replica.WALStream, replica.Spec.User)
			if err != nil && ctx.Err() == nil {
				slog.Warn("a WAL stream's renewed credential was not written", "replica", s.id, "error", err)
			} else if written {
				slog.Info("a WAL stream's credential was renewed", "replica", s.id)
			}
			s.markDraining(replica)
		}
		select {
		case <-ctx.Done():
			return
		case <-arrived:
		case <-ticker.C:
		}
	}
}
