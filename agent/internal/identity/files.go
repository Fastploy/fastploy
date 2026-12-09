package identity

import (
	"bytes"
	"crypto/ed25519"
	"crypto/x509"
	"encoding/pem"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"syscall"

	"filippo.io/age"
)

// The identity directory holds both keys and server.json, owned by the Agent's user (root on a Server), mode 0700,
// its files 0600. Nothing in it is ever a symbolic link, and nothing in it is ever replaced.

// ErrNoIdentity is returned by Load when the Server has no keys yet.
var ErrNoIdentity = errors.New("this Server has no identity yet")

const temporaryPrefix = ".identity-"

// Save writes both keys at once: into a new temporary directory beside directory, synced to disk, then renamed into
// place, so a crash leaves both keys or neither. It refuses when directory already holds anything: a Server keeps its
// identity through every repair, and only uninstall deletes it.
func (id *Identity) Save(directory string) error {
	parent := filepath.Dir(directory)
	if err := os.MkdirAll(parent, 0o755); err != nil {
		return err
	}
	removeLeftovers(parent)
	temporary, err := os.MkdirTemp(parent, temporaryPrefix)
	if err != nil {
		return err
	}
	defer os.RemoveAll(temporary)
	signing, err := x509.MarshalPKCS8PrivateKey(id.signing)
	if err != nil {
		return err
	}
	files := []struct {
		name string
		data []byte
	}{
		{signingKeyFile, pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: signing})},
		{sealingKeyFile, []byte("# public key: " + id.SealingKey() + "\n" + id.sealing.String() + "\n")},
	}
	for _, file := range files {
		if err := writeFileSynced(filepath.Join(temporary, file.name), file.data); err != nil {
			return err
		}
	}
	if err := syncDirectory(temporary); err != nil {
		return err
	}
	// rename(2) takes the place of a missing or empty directory and refuses one that holds anything.
	if err := os.Rename(temporary, directory); err != nil {
		return fmt.Errorf("keep the existing identity in %s: %w", directory, err)
	}
	return syncDirectory(parent)
}

// removeLeftovers deletes the temporary directories of saves that a crash interrupted.
func removeLeftovers(parent string) {
	leftovers, _ := filepath.Glob(filepath.Join(parent, temporaryPrefix+"*"))
	for _, leftover := range leftovers {
		_ = os.RemoveAll(leftover)
	}
}

func writeFileSynced(path string, data []byte) error {
	file, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	if _, err := file.Write(data); err != nil {
		file.Close()
		return err
	}
	if err := file.Sync(); err != nil {
		file.Close()
		return err
	}
	return file.Close()
}

func syncDirectory(path string) error {
	directory, err := os.Open(path)
	if err != nil {
		return err
	}
	defer directory.Close()
	return directory.Sync()
}

// writeNew writes data to a temporary file and links it into place, so a file is either whole or absent and an
// existing one is never overwritten, then syncs the directory.
func writeNew(path string, data []byte) error {
	temporary := filepath.Join(filepath.Dir(path), "."+filepath.Base(path)+".new")
	_ = os.Remove(temporary)
	if err := writeFileSynced(temporary, data); err != nil {
		return err
	}
	defer os.Remove(temporary)
	if err := os.Link(temporary, path); err != nil {
		return fmt.Errorf("keep the existing %s: %w", filepath.Base(path), err)
	}
	return syncDirectory(filepath.Dir(path))
}

// Load reads the keys Save wrote. It refuses a directory or file that another user could read or that a symbolic
// link stands for, and a directory holding one key without the other.
func Load(directory string) (*Identity, error) {
	if err := checkPrivate(directory, true); err != nil {
		return nil, err
	}
	signingPEM, signingErr := readPrivate(filepath.Join(directory, signingKeyFile))
	sealingText, sealingErr := readPrivate(filepath.Join(directory, sealingKeyFile))
	if errors.Is(signingErr, ErrNoIdentity) && errors.Is(sealingErr, ErrNoIdentity) {
		return nil, ErrNoIdentity
	}
	if err := errors.Join(missingAsIncomplete(signingErr), missingAsIncomplete(sealingErr)); err != nil {
		return nil, err
	}
	signing, err := parseSigningKey(signingPEM)
	if err != nil {
		return nil, err
	}
	sealing, err := parseSealingKey(sealingText)
	if err != nil {
		return nil, err
	}
	return &Identity{signing: signing, sealing: sealing}, nil
}

func missingAsIncomplete(err error) error {
	if errors.Is(err, ErrNoIdentity) {
		return errors.New("the identity holds one key without the other")
	}
	return err
}

func parseSigningKey(data []byte) (ed25519.PrivateKey, error) {
	block, _ := pem.Decode(data)
	if block == nil || block.Type != "PRIVATE KEY" {
		return nil, fmt.Errorf("%s is not a PEM private key", signingKeyFile)
	}
	parsed, err := x509.ParsePKCS8PrivateKey(block.Bytes)
	if err != nil {
		return nil, fmt.Errorf("%s: %w", signingKeyFile, err)
	}
	signing, ok := parsed.(ed25519.PrivateKey)
	if !ok {
		return nil, fmt.Errorf("%s is not an Ed25519 key", signingKeyFile)
	}
	return signing, nil
}

func parseSealingKey(data []byte) (*age.X25519Identity, error) {
	identities, err := age.ParseIdentities(bytes.NewReader(data))
	if err != nil {
		return nil, fmt.Errorf("%s: %w", sealingKeyFile, err)
	}
	if len(identities) != 1 {
		return nil, fmt.Errorf("%s must hold one X25519 identity", sealingKeyFile)
	}
	sealing, ok := identities[0].(*age.X25519Identity)
	if !ok {
		return nil, fmt.Errorf("%s must hold one X25519 identity", sealingKeyFile)
	}
	return sealing, nil
}

func readPrivate(path string) ([]byte, error) {
	if err := checkPrivate(path, false); err != nil {
		return nil, err
	}
	return os.ReadFile(path)
}

// checkPrivate refuses path unless it is a directory (or a regular file) owned by this process's user, that no
// other user can read, and not a symbolic link. A path that does not exist is ErrNoIdentity.
func checkPrivate(path string, directory bool) error {
	info, err := os.Lstat(path)
	if errors.Is(err, fs.ErrNotExist) {
		return ErrNoIdentity
	}
	if err != nil {
		return err
	}
	name := filepath.Base(path)
	if directory && !info.IsDir() || !directory && !info.Mode().IsRegular() {
		return fmt.Errorf("%s is not a plain %s (mode %s)", name, map[bool]string{true: "directory", false: "file"}[directory], info.Mode())
	}
	if info.Mode().Perm()&0o077 != 0 {
		return fmt.Errorf("%s is readable by other users (mode %04o)", name, info.Mode().Perm())
	}
	if stat, ok := info.Sys().(*syscall.Stat_t); ok && int(stat.Uid) != os.Geteuid() {
		return fmt.Errorf("%s belongs to user %d, not to the Agent's user %d", name, stat.Uid, os.Geteuid())
	}
	return nil
}

// LoadOrCreate loads the Server's keys, or generates and saves them when it has none. created says which.
func LoadOrCreate(directory string) (id *Identity, created bool, err error) {
	id, err = Load(directory)
	if !errors.Is(err, ErrNoIdentity) {
		return id, false, err
	}
	if id, err = Generate(); err != nil {
		return nil, false, err
	}
	if err := id.Save(directory); err != nil {
		return nil, false, err
	}
	return id, true, nil
}
