// Package initproc is fastploy-init's code: the variables file the Agent opens into tmpfs for each container, the
// `$(NAME)` expansion of the command and arguments, and the exec of the image's entrypoint that keeps PID 1. It uses
// only the standard library, so fastploy-init stays a small static binary.
package initproc

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"syscall"
)

// The paths inside every container started from a sealed bundle: fastploy-init itself and its variables, both bind
// mounted read-only by the Agent.
const (
	Path    = "/.fastploy/init"
	EnvPath = "/.fastploy/env"
)

// Variable is one environment variable, in the order the bundle lists them.
type Variable struct {
	Name, Value string
}

// ValidName says whether name can be an environment variable's name: not empty, without "=" or NUL; any other
// printable name is accepted.
func ValidName(name string) bool {
	if name == "" || strings.ContainsAny(name, "=\x00") {
		return false
	}
	for _, r := range name {
		if r < 0x20 || r == 0x7f {
			return false
		}
	}
	return true
}

// EncodeEnv is the variables file: each variable as NAME=VALUE followed by NUL, so values may hold newlines.
func EncodeEnv(variables []Variable) ([]byte, error) {
	var buffer bytes.Buffer
	for _, variable := range variables {
		if !ValidName(variable.Name) {
			return nil, fmt.Errorf("%q cannot name a variable", variable.Name)
		}
		if strings.ContainsRune(variable.Value, 0) {
			return nil, fmt.Errorf("the variable %s holds a NUL byte", variable.Name)
		}
		buffer.WriteString(variable.Name)
		buffer.WriteByte('=')
		buffer.WriteString(variable.Value)
		buffer.WriteByte(0)
	}
	return buffer.Bytes(), nil
}

// DecodeEnv reads a variables file.
func DecodeEnv(data []byte) ([]Variable, error) {
	if len(data) == 0 {
		return nil, nil
	}
	if data[len(data)-1] != 0 {
		return nil, errors.New("the variables file does not end with NUL")
	}
	entries := strings.Split(string(data[:len(data)-1]), "\x00")
	variables := make([]Variable, 0, len(entries))
	for _, entry := range entries {
		name, value, ok := strings.Cut(entry, "=")
		if !ok || !ValidName(name) {
			return nil, fmt.Errorf("the variables file holds an entry that names no variable")
		}
		variables = append(variables, Variable{Name: name, Value: value})
	}
	return variables, nil
}

// Environ is variables as NAME=VALUE.
func Environ(variables []Variable) []string {
	out := make([]string, len(variables))
	for i, variable := range variables {
		out[i] = variable.Name + "=" + variable.Value
	}
	return out
}

// MergeEnv is base (NAME=VALUE entries, such as the image's) with every variable set: a variable replaces the entry of
// the same name in place, a new one is appended, and a later variable of the same name wins, as a Pod's env does.
func MergeEnv(base []string, variables []Variable) []string {
	out := make([]string, 0, len(base)+len(variables))
	index := map[string]int{}
	set := func(name, entry string) {
		if at, ok := index[name]; ok {
			out[at] = entry
			return
		}
		index[name] = len(out)
		out = append(out, entry)
	}
	for _, entry := range base {
		name, _, _ := strings.Cut(entry, "=")
		set(name, entry)
	}
	for _, variable := range variables {
		set(variable.Name, variable.Name+"="+variable.Value)
	}
	return out
}

// Expand expands a command or argument: `$(NAME)` becomes the variable's value, `$$` a single
// `$`, and a reference to an unknown name, an unclosed `$(` or a `$` before anything else stays as written.
func Expand(input string, lookup func(string) (string, bool)) string {
	var out strings.Builder
	for i := 0; i < len(input); i++ {
		if input[i] != '$' || i+1 == len(input) {
			out.WriteByte(input[i])
			continue
		}
		switch next := input[i+1]; next {
		case '$':
			out.WriteByte('$')
			i++
		case '(':
			end := strings.IndexByte(input[i+2:], ')')
			if end < 0 {
				out.WriteString("$(")
				i++
				continue
			}
			name := input[i+2 : i+2+end]
			if value, ok := lookup(name); ok {
				out.WriteString(value)
			} else {
				out.WriteString("$(" + name + ")")
			}
			i += 2 + end
		default:
			out.WriteByte('$')
			out.WriteByte(next)
			i++
		}
	}
	return out.String()
}

// Prepare is what fastploy-init executes: args with every `$(NAME)` of the variables expanded, the environment base
// with the variables set, and the program args[0] found on that environment's PATH.
func Prepare(args, base []string, variables []Variable, find func(name, path string) (string, error)) (string,
	[]string, []string, error) {
	if len(args) == 0 {
		return "", nil, nil, errors.New("nothing to run: the image names no entrypoint or command")
	}
	values := map[string]string{}
	for _, variable := range variables {
		values[variable.Name] = variable.Value
	}
	lookup := func(name string) (string, bool) {
		value, ok := values[name]
		return value, ok
	}
	expanded := make([]string, len(args))
	for i, arg := range args {
		expanded[i] = Expand(arg, lookup)
	}
	env := MergeEnv(base, variables)
	path := ""
	for _, entry := range env {
		if value, ok := strings.CutPrefix(entry, "PATH="); ok {
			path = value
		}
	}
	program, err := find(expanded[0], path)
	if err != nil {
		return "", nil, nil, err
	}
	return program, expanded, env, nil
}

// LookPath finds name as a shell does: a name with a slash as it is, otherwise the first executable regular file of
// that name in path's directories (the default PATH when path is empty).
func LookPath(name, path string) (string, error) {
	if strings.Contains(name, "/") {
		return name, nil
	}
	if path == "" {
		path = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
	}
	for _, directory := range filepath.SplitList(path) {
		if directory == "" {
			directory = "."
		}
		candidate := filepath.Join(directory, name)
		if info, err := os.Stat(candidate); err == nil && info.Mode().IsRegular() && info.Mode().Perm()&0o111 != 0 {
			return candidate, nil
		}
	}
	return "", fmt.Errorf("%s: executable file not found in $PATH", name)
}

// Main is fastploy-init: it reads the variables from EnvPath, expands the arguments it was given (the image's
// entrypoint and command, or the App's), and executes them in its own place, so the App's program is PID 1 and
// receives every signal itself. It returns only when it could not.
func Main(args []string) error {
	data, err := os.ReadFile(EnvPath)
	if err != nil {
		return fmt.Errorf("the variables: %w", err)
	}
	variables, err := DecodeEnv(data)
	if err != nil {
		return err
	}
	program, argv, env, err := Prepare(args, os.Environ(), variables, LookPath)
	if err != nil {
		return err
	}
	return fmt.Errorf("%s: %w", argv[0], syscall.Exec(program, argv, env))
}

// CheckFlag, as fastploy-init's only argument, runs the runtime check's process instead of an App's
// entrypoint: it drops from root to CheckUser and exits.
const CheckFlag = "--check-privilege-drop"

// CheckUser is the user and group the runtime check drops to: nobody's.
const CheckUser = 65534

// DropPrivileges drops a process running as root to the user and group id, without supplementary groups, as gosu and
// every database image's entrypoint do before they start the database: Go's setgroups, setgid and setuid, which apply
// to every thread of the process. A kernel on which that hangs or fails starts no database, though the Server looks
// healthy (kernel 7.0.0-42 made gosu hang). It checks the process runs as that user after.
func DropPrivileges(id int) error {
	if err := syscall.Setgroups([]int{}); err != nil {
		return fmt.Errorf("setgroups: %w", err)
	}
	if err := syscall.Setgid(id); err != nil {
		return fmt.Errorf("setgid %d: %w", id, err)
	}
	if err := syscall.Setuid(id); err != nil {
		return fmt.Errorf("setuid %d: %w", id, err)
	}
	if os.Getuid() != id || os.Geteuid() != id || os.Getgid() != id || os.Getegid() != id {
		return fmt.Errorf("the process runs as user %d and group %d, not %d", os.Geteuid(), os.Getegid(), id)
	}
	return nil
}
