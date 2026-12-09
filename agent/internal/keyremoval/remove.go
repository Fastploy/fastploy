// Package keyremoval removes one SSH key from an account's authorized_keys files, when someone asks for it on
// the Security tab. It is the only part of the Agent that edits those files.
package keyremoval

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"syscall"

	"github.com/fastploy/fastploy/agent/internal/hostsecurity"
)

// Request names the key by its SHA256 fingerprint, as the security report listed it.
type Request struct {
	ID          string `json:"id"`
	Account     string `json:"account"`
	Fingerprint string `json:"fingerprint"`
}

type Result struct {
	ID      string `json:"id"`
	State   string `json:"state"`
	Removed int    `json:"removed"`
	Error   string `json:"error,omitempty"`
}

// readCurrent reads the file again just before replacing it; tests change the file in between.
var readCurrent = os.ReadFile

// attempts is how often a file that changed between reading and replacing it is read again.
const attempts = 3

// Remove deletes every line of the account's authorized_keys files that holds the key, and nothing else. It
// rewrites each file atomically, keeping every other line byte for byte (comments, options, malformed lines,
// CRLF endings) and the file's owner and mode. A symlinked file is rewritten where it points.
func Remove(ctx context.Context, host hostsecurity.Host, request Request) Result {
	result := Result{ID: request.ID, State: "FAILED"}
	if !strings.HasPrefix(request.Fingerprint, "SHA256:") {
		result.Error = "Fastploy names keys by their SHA256 fingerprint."
		return result
	}
	accounts, err := hostsecurity.SignInAccounts(ctx, host)
	if err != nil {
		result.Error = err.Error()
		return result
	}
	var files []string
	for _, account := range accounts {
		if account.Name == request.Account {
			files = account.Files
		}
	}
	if files == nil {
		result.Error = fmt.Sprintf("The account %s cannot sign in on this Server.", request.Account)
		return result
	}
	var failures []error
	done := map[string]bool{}
	for _, file := range files {
		target, err := filepath.EvalSymlinks(file)
		if errors.Is(err, fs.ErrNotExist) || done[target] {
			continue
		}
		done[target] = true
		removed, err := removeFromFile(target, request.Fingerprint)
		result.Removed += removed
		if err != nil {
			failures = append(failures, fmt.Errorf("%s: %w", file, err))
		}
	}
	switch {
	case len(failures) > 0:
		result.Error = errors.Join(failures...).Error()
	case result.Removed == 0:
		result.Error = "The key is no longer on the Server."
	default:
		result.State = "SUCCEEDED"
	}
	return result
}

func removeFromFile(target, fingerprint string) (int, error) {
	for range attempts {
		original, err := os.ReadFile(target)
		if err != nil {
			return 0, err
		}
		kept, removed := withoutKey(original, fingerprint)
		if removed == 0 {
			return 0, nil
		}
		replaced, err := replace(target, original, kept)
		if err != nil || replaced {
			return removed, err
		}
	}
	return 0, errors.New("the file kept changing while Fastploy removed the key, so nothing was removed from it; try again")
}

// withoutKey drops the lines that hold the key and keeps every other byte.
func withoutKey(content []byte, fingerprint string) ([]byte, int) {
	var kept bytes.Buffer
	removed := 0
	for _, line := range bytes.SplitAfter(content, []byte("\n")) {
		if key, ok := hostsecurity.ParseAuthorizedKey(string(line)); ok && key.Fingerprint == fingerprint {
			removed++
			continue
		}
		kept.Write(line)
	}
	return kept.Bytes(), removed
}

// replace writes content next to target with its owner and mode, and renames it over target only if target
// still holds original. It returns false, having changed nothing, when target changed meanwhile.
func replace(target string, original, content []byte) (bool, error) {
	info, err := os.Stat(target)
	if err != nil {
		return false, err
	}
	temp, err := os.CreateTemp(filepath.Dir(target), ".fastploy-authorized-keys-*")
	if err != nil {
		return false, err
	}
	defer os.Remove(temp.Name())
	if err := writeLike(temp, info, content); err != nil {
		return false, err
	}
	// Something else, such as cloud-init, may have written the file since it was read; its change must not be
	// lost. The window between this read and the rename is microseconds.
	current, err := readCurrent(target)
	if err != nil || !bytes.Equal(current, original) {
		return false, err
	}
	if err := os.Rename(temp.Name(), target); err != nil {
		return false, err
	}
	if dir, err := os.Open(filepath.Dir(target)); err == nil {
		_ = dir.Sync()
		_ = dir.Close()
	}
	return true, nil
}

func writeLike(file *os.File, info fs.FileInfo, content []byte) error {
	defer file.Close()
	if _, err := file.Write(content); err != nil {
		return err
	}
	if err := file.Chmod(info.Mode().Perm()); err != nil {
		return err
	}
	if stat, ok := info.Sys().(*syscall.Stat_t); ok {
		if err := file.Chown(int(stat.Uid), int(stat.Gid)); err != nil {
			return err
		}
	}
	if err := file.Sync(); err != nil {
		return err
	}
	return file.Close()
}
