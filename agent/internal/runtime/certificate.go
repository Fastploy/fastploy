package runtime

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"time"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

// reloadTimeout bounds a certificate's reload command in the container.
const reloadTimeout = time.Minute

// The files of a served certificate, and the record of the chain its container last loaded.
const (
	certificateFile = "tls.crt"
	keyFile         = "tls.key"
	reloadedFile    = ".reloaded"
)

// validateCertificate refuses a served certificate the Agent could not write: a path that is not absolute and clean,
// a chain without a PEM certificate, a key that is not base64, or no reload command.
func validateCertificate(certificate *v1.ServedCertificate) error {
	if certificate == nil {
		return nil
	}
	if !archivePath(certificate.Path) || certificate.Path == "/" {
		return fmt.Errorf("the certificate path %q is not an absolute, clean path below /", certificate.Path)
	}
	if !strings.Contains(certificate.Chain, "-----BEGIN CERTIFICATE-----") {
		return errors.New("the certificate has no PEM chain")
	}
	if _, err := base64.StdEncoding.DecodeString(certificate.SealedKey); err != nil || certificate.SealedKey == "" {
		return errors.New("the certificate's sealed key is not base64")
	}
	if len(certificate.Reload) == 0 {
		return errors.New("the certificate has no reload command")
	}
	return nil
}

// certificateDirectory is where a container's served certificate is written, beside its variables on tmpfs.
func (s Secrets) certificateDirectory(id string) string { return filepath.Join(s.container(id), "tls") }

// WriteCertificate writes the chain and the opened key into the container's certificate directory, each replaced by a
// rename so the server never reads half a file, and answers the mount that binds the directory at the certificate's
// path. The directory is 0755 and the files the container's user's, or readable by every user when the image's user
// runs.
func (s Secrets) WriteCertificate(id string, chain, key []byte, user *v1.ContainerUser, path string) (Mount, error) {
	if err := s.ready(); err != nil {
		return Mount{}, err
	}
	directory := s.certificateDirectory(id)
	if err := os.MkdirAll(directory, 0o755); err != nil {
		return Mount{}, err
	}
	for name, content := range map[string][]byte{certificateFile: chain, keyFile: key} {
		temporary := filepath.Join(directory, "."+name)
		if err := writeOwned(temporary, content, 0o400, user); err != nil {
			return Mount{}, fmt.Errorf("the certificate's %s: %w", name, err)
		}
		if err := os.Rename(temporary, filepath.Join(directory, name)); err != nil {
			return Mount{}, err
		}
	}
	return Mount{Source: directory, Destination: path}, nil
}

// reloaded is the fingerprint of the chain the container last loaded, empty before any.
func (s Secrets) reloaded(id string) string {
	data, _ := os.ReadFile(filepath.Join(s.certificateDirectory(id), reloadedFile))
	return string(data)
}

func (s Secrets) markReloaded(id, fingerprint string) error {
	return os.WriteFile(filepath.Join(s.certificateDirectory(id), reloadedFile), []byte(fingerprint), 0o600)
}

func chainFingerprint(chain string) string {
	sum := sha256.Sum256([]byte(chain))
	return hex.EncodeToString(sum[:])
}

// writeCertificate opens the certificate's key and writes both files for the container; it does not record the chain
// as loaded, since only a container start or a reload that passed loads it.
func (r *Reconciler) writeCertificate(id string, spec v1.RuntimeSpec) (Mount, error) {
	certificate := spec.Certificate
	if r.Artifacts == nil || r.Artifacts.Open == nil {
		return Mount{}, errors.New("this Agent cannot open a certificate's key")
	}
	sealed, err := base64.StdEncoding.DecodeString(certificate.SealedKey)
	if err != nil {
		return Mount{}, err
	}
	key, err := r.Artifacts.Open(sealed)
	if err != nil {
		return Mount{}, fmt.Errorf("the certificate's key: %w", err)
	}
	return r.Secrets.WriteCertificate(id, []byte(certificate.Chain), key, spec.User, certificate.Path)
}

// renewCertificate writes a certificate the running container has not loaded yet and runs its reload command; each
// sync tries again until the reload passes.
func (s *supervisor) renewCertificate(spec v1.RuntimeSpec) {
	defer s.renewing.Store(false)
	fingerprint := chainFingerprint(spec.Certificate.Chain)
	if s.r.Secrets.reloaded(s.id) == fingerprint {
		return
	}
	// The mark is cleared before the files change, so an Agent stopped anywhere from here on reloads again.
	if err := s.r.Secrets.markReloaded(s.id, ""); err != nil {
		slog.Warn("a renewed certificate was not recorded", "replica", s.id, "error", err)
		return
	}
	if _, err := s.r.writeCertificate(s.id, spec); err != nil {
		slog.Warn("a renewed certificate was not written", "replica", s.id, "error", err)
		return
	}
	ctx, cancel := context.WithTimeout(s.ctx, reloadTimeout)
	defer cancel()
	if err := (Checks{Runtime: s.r.exec}).command(ctx, s.id, spec.Certificate.Reload); err != nil {
		slog.Warn("a renewed certificate was not reloaded; the next sync tries again", "replica", s.id, "error", err)
		return
	}
	if err := s.r.Secrets.markReloaded(s.id, fingerprint); err != nil {
		slog.Warn("a renewed certificate was not recorded", "replica", s.id, "error", err)
		return
	}
	slog.Info("a renewed certificate was loaded", "replica", s.id)
}
