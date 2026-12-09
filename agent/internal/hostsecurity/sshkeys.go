package hostsecurity

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"io/fs"
	"path"
	"strings"
)

// sshKeyLimit bounds the keys one report carries; a Server with more says so with Truncated.
const sshKeyLimit = 500

// fieldLimit bounds a key's comment and options, which are free text in a file anyone with the account can edit.
const fieldLimit = 256

// SSHKeys lists the keys in the authorized_keys files of every account that can sign in.
type SSHKeys struct {
	Keys []SSHKey `json:"keys"`
	// MalformedLines counts lines that are neither a key, a comment nor empty. They are left untouched.
	MalformedLines int  `json:"malformedLines"`
	Truncated      bool `json:"truncated"`
}

type SSHKey struct {
	Account     string `json:"account"`
	Type        string `json:"type"`
	Fingerprint string `json:"fingerprint"`
	Comment     string `json:"comment"`
	// From and Command are the from= and command= options, which limit what the key can do.
	From    string `json:"from"`
	Command string `json:"command"`
	Options string `json:"options"`
	File    string `json:"file"`
}

// AuthorizedKey is one key line of an authorized_keys file.
type AuthorizedKey struct {
	Type        string
	Fingerprint string
	Comment     string
	Options     string
}

var keyTypes = map[string]bool{
	"ssh-rsa": true, "ssh-dss": true, "ssh-ed25519": true,
	"ecdsa-sha2-nistp256": true, "ecdsa-sha2-nistp384": true, "ecdsa-sha2-nistp521": true,
	"sk-ssh-ed25519@openssh.com": true, "sk-ecdsa-sha2-nistp256@openssh.com": true,
}

func isKeyType(value string) bool {
	return keyTypes[value] || keyTypes[strings.TrimSuffix(value, "-cert-v01@openssh.com")]
}

// ParseAuthorizedKey reads one line of an authorized_keys file as sshd does: optional options, a key type,
// the key in base64, and an optional comment. ok is false for comments, blank lines and anything malformed.
func ParseAuthorizedKey(line string) (key AuthorizedKey, ok bool) {
	line = strings.TrimSpace(line)
	if line == "" || strings.HasPrefix(line, "#") {
		return AuthorizedKey{}, false
	}
	fields := strings.Fields(line)
	if !isKeyType(fields[0]) {
		options, rest := splitOptions(line)
		key.Options = options
		fields = strings.Fields(rest)
	}
	if len(fields) < 2 || !isKeyType(fields[0]) {
		return AuthorizedKey{}, false
	}
	blob, err := base64.StdEncoding.DecodeString(fields[1])
	if err != nil || len(blob) == 0 {
		return AuthorizedKey{}, false
	}
	sum := sha256.Sum256(blob)
	key.Type = fields[0]
	key.Fingerprint = "SHA256:" + base64.RawStdEncoding.EncodeToString(sum[:])
	key.Comment = strings.Join(fields[2:], " ")
	return key, true
}

// splitOptions cuts the options field off a line: it ends at the first space outside double quotes.
func splitOptions(line string) (options, rest string) {
	quoted := false
	for index, char := range line {
		switch {
		case char == '"' && (index == 0 || line[index-1] != '\\'):
			quoted = !quoted
		case (char == ' ' || char == '\t') && !quoted:
			return line[:index], strings.TrimSpace(line[index:])
		}
	}
	return line, ""
}

// option returns the value of one option, such as from="10.0.0.0/8", without its quotes.
func option(options, name string) string {
	for _, part := range splitOptionList(options) {
		key, value, found := strings.Cut(part, "=")
		if found && strings.EqualFold(key, name) {
			if len(value) >= 2 && strings.HasPrefix(value, `"`) && strings.HasSuffix(value, `"`) {
				value = value[1 : len(value)-1]
			}
			return strings.ReplaceAll(value, `\"`, `"`)
		}
	}
	return ""
}

func splitOptionList(options string) []string {
	parts := []string{}
	quoted, start := false, 0
	for index, char := range options {
		switch {
		case char == '"' && (index == 0 || options[index-1] != '\\'):
			quoted = !quoted
		case char == ',' && !quoted:
			parts = append(parts, options[start:index])
			start = index + 1
		}
	}
	return append(parts, options[start:])
}

// AuthorizedKeyFiles is where sshd looks for an account's keys, from `sshd -T`'s authorizedkeysfile with
// %h, %u, %U and %% expanded and relative paths taken from the home directory. Without OpenSSH's settings
// it uses OpenSSH's default.
func AuthorizedKeyFiles(patterns []string, name, uid, home string) []string {
	files := []string{}
	for _, pattern := range patterns {
		if pattern == "none" {
			continue
		}
		expanded := strings.NewReplacer("%%", "%", "%h", home, "%u", name, "%U", uid).Replace(pattern)
		if !strings.HasPrefix(expanded, "/") {
			if home == "" {
				continue
			}
			expanded = path.Join(home, expanded)
		}
		files = append(files, path.Clean(expanded))
	}
	return files
}

var defaultAuthorizedKeysFiles = []string{".ssh/authorized_keys", ".ssh/authorized_keys2"}

// AuthorizedKeysPatterns reads authorizedkeysfile from `sshd -T`, or OpenSSH's default when it cannot.
func AuthorizedKeysPatterns(ctx context.Context, host Host) []string {
	_, _ = host.Run(ctx, "mkdir", "-p", "-m", "0755", "/run/sshd")
	output, err := host.Run(ctx, "sshd", "-T")
	if err != nil {
		return defaultAuthorizedKeysFiles
	}
	for _, line := range strings.Split(string(output), "\n") {
		if value, found := strings.CutPrefix(strings.TrimSpace(line), "authorizedkeysfile "); found {
			return strings.Fields(value)
		}
	}
	return defaultAuthorizedKeysFiles
}

// SignInAccount is an account that can sign in, with the authorized_keys files sshd reads for it.
type SignInAccount struct {
	Name  string
	UID   string
	Files []string
}

// SignInAccounts lists the accounts with a login shell, with their key files.
func SignInAccounts(ctx context.Context, host Host) ([]SignInAccount, error) {
	passwd, err := host.ReadFile("/etc/passwd")
	if err != nil {
		return nil, err
	}
	patterns := AuthorizedKeysPatterns(ctx, host)
	accounts := []SignInAccount{}
	for _, account := range parsePasswd(passwd) {
		if !canLogIn(account.shell) {
			continue
		}
		files := AuthorizedKeyFiles(patterns, account.name, account.uid, account.home)
		accounts = append(accounts, SignInAccount{Name: account.name, UID: account.uid, Files: files})
	}
	return accounts, nil
}

func collectSSHKeys(ctx context.Context, host Host, report *Report) error {
	report.SSHKeys = SSHKeys{Keys: []SSHKey{}}
	accounts, err := SignInAccounts(ctx, host)
	if err != nil {
		return err
	}
	var failures []error
	seen := map[string]bool{}
	for _, account := range accounts {
		for _, file := range account.Files {
			// Two patterns can name one file, such as %h/.ssh/authorized_keys next to .ssh/authorized_keys.
			if seen[account.Name+" "+file] {
				continue
			}
			seen[account.Name+" "+file] = true
			content, err := host.ReadFile(file)
			if errors.Is(err, fs.ErrNotExist) {
				continue
			}
			if err != nil {
				failures = append(failures, err)
				continue
			}
			addKeys(&report.SSHKeys, account.Name, file, string(content))
		}
	}
	return errors.Join(failures...)
}

func addKeys(keys *SSHKeys, account, file, content string) {
	for _, line := range strings.Split(content, "\n") {
		key, ok := ParseAuthorizedKey(line)
		if !ok {
			if trimmed := strings.TrimSpace(line); trimmed != "" && !strings.HasPrefix(trimmed, "#") {
				keys.MalformedLines++
			}
			continue
		}
		if len(keys.Keys) == sshKeyLimit {
			keys.Truncated = true
			return
		}
		keys.Keys = append(keys.Keys, SSHKey{
			Account:     account,
			Type:        key.Type,
			Fingerprint: key.Fingerprint,
			Comment:     clip(key.Comment),
			From:        clip(option(key.Options, "from")),
			Command:     clip(option(key.Options, "command")),
			Options:     clip(key.Options),
			File:        file,
		})
	}
}

func clip(value string) string {
	if len(value) <= fieldLimit {
		return value
	}
	// Cut on a rune boundary so the report stays valid UTF-8; the ellipsis takes three bytes.
	return strings.ToValidUTF8(value[:fieldLimit-3], "") + "…"
}
