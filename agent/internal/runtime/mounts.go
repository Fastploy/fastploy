package runtime

import (
	"encoding/base64"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strconv"

	"golang.org/x/sys/unix"

	"github.com/fastploy/fastploy/agent/internal/initproc"
	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

// Mount is a file or directory bind mounted into a container: read-only, and without exec, unless it is a volume's.
type Mount struct {
	Source      string
	Destination string
	// Volume is a volume's staging directory: writable unless ReadOnly, with exec.
	Volume   bool
	ReadOnly bool
	// Images is a container's image mounts' directory (withImageMounts): read-only with exec, bound with slave
	// propagation so images mounted into it later reach the container.
	Images bool
}

// Secrets opens a container's sealed bundle into tmpfs (Directory/<container>/, 0700, on /run): its variables file, which
// fastploy-init reads and exec'd processes receive, and its file mounts. Nothing there survives a reboot, and a
// container's directory goes with the container.
type Secrets struct {
	Directory string
	// RequireTmpfs refuses a Directory that is not on tmpfs; tests leave it off.
	RequireTmpfs bool
}

// SystemSecrets is the running Server's, under /run.
func SystemSecrets() Secrets {
	return Secrets{Directory: "/run/fastploy/secrets", RequireTmpfs: true}
}

func (s Secrets) container(id string) string { return filepath.Join(s.Directory, id) }

func (s Secrets) envPath(id string) string { return filepath.Join(s.container(id), "env") }

// Prepare writes the container's variables and file mounts, readable by the container's user (or root's when the
// image's runs), and answers the mounts fastploy-init and the files need: the variables at initproc.EnvPath, each file
// at its path.
func (s Secrets) Prepare(id string, bundle v1.SealedBundle, user *v1.ContainerUser) ([]Mount, error) {
	if err := s.ready(); err != nil {
		return nil, err
	}
	directory := s.container(id)
	if err := os.RemoveAll(directory); err != nil {
		return nil, err
	}
	if err := os.MkdirAll(filepath.Join(directory, "files"), 0o700); err != nil {
		return nil, err
	}
	variables := make([]initproc.Variable, len(bundle.Variables))
	for i, variable := range bundle.Variables {
		variables[i] = initproc.Variable{Name: variable.Name, Value: variable.Value}
	}
	env, err := initproc.EncodeEnv(variables)
	if err != nil {
		return nil, err
	}
	if err := writeOwned(s.envPath(id), env, 0o400, user); err != nil {
		return nil, fmt.Errorf("the variables: %w", err)
	}
	mounts := []Mount{{Source: s.envPath(id), Destination: initproc.EnvPath}}
	for i, file := range bundle.Files {
		content, err := base64.StdEncoding.DecodeString(file.Content)
		if err != nil {
			return nil, fmt.Errorf("the file mount %s: %w", file.Path, err)
		}
		source := filepath.Join(directory, "files", strconv.Itoa(i))
		if err := writeOwned(source, content, os.FileMode(file.Mode)&os.ModePerm, user); err != nil {
			return nil, fmt.Errorf("the file mount %s: %w", file.Path, err)
		}
		mounts = append(mounts, Mount{Source: source, Destination: file.Path})
	}
	return mounts, nil
}

// ready makes Directory, 0700, and checks it is on tmpfs when it must be.
func (s Secrets) ready() error {
	if err := os.MkdirAll(s.Directory, 0o700); err != nil {
		return err
	}
	if err := os.Chmod(s.Directory, 0o700); err != nil {
		return err
	}
	if !s.RequireTmpfs {
		return nil
	}
	var stat unix.Statfs_t
	if err := unix.Statfs(s.Directory, &stat); err != nil {
		return err
	}
	if !isTmpfs(stat) {
		return fmt.Errorf("%s is not on tmpfs, so variables would reach the disk", s.Directory)
	}
	return nil
}

// writeOwned writes a file with mode, owned by the container's user and group when it names one, otherwise by root
// and readable by everyone in the container.
func writeOwned(path string, data []byte, mode os.FileMode, user *v1.ContainerUser) error {
	if user == nil {
		mode |= 0o444
	}
	if err := os.WriteFile(path, data, 0o600); err != nil {
		return err
	}
	if user != nil && os.Geteuid() == 0 {
		if err := os.Chown(path, user.UID, user.GID); err != nil {
			return err
		}
	}
	return os.Chmod(path, mode)
}

// Env is the container's variables as NAME=VALUE, read from its tmpfs, for a process exec'd in it; none when the
// container has no sealed bundle.
func (s Secrets) Env(id string) ([]initproc.Variable, error) {
	data, err := os.ReadFile(s.envPath(id))
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return initproc.DecodeEnv(data)
}

// Prepared says whether the container's variables are in tmpfs.
func (s Secrets) Prepared(id string) bool {
	_, err := os.Stat(s.envPath(id))
	return err == nil
}

// Remove deletes the container's directory.
func (s Secrets) Remove(id string) error {
	if s.Directory == "" {
		return nil
	}
	return os.RemoveAll(s.container(id))
}
