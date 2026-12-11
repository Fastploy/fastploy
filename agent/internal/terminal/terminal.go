// Package terminal runs an interactive program in a pseudo-terminal the Agent owns: the Server terminal's login shell
// and, through containerd, a container's.
package terminal

import (
	"errors"
	"io"
)

// Type is the TERM of every terminal: what the dashboard's terminal, xterm.js, emulates.
const Type = "xterm-256color"

// Shell is the interactive program behind a terminal session.
type Shell interface {
	io.ReadWriter
	Resize(cols, rows uint16) error
	Close() error
}

// ErrShellExited is what Read returns once the program has exited.
var ErrShellExited = errors.New("the shell exited")

// Command opens a login shell as root in its own transient unit, outside the Agent's sandbox, so it behaves like a
// normal root login: home directories are visible, and sudo works. systemd-run forwards between the unit's own
// pseudo-terminal and the Agent's, including size changes.
func Command(sessionID string) []string {
	return []string{
		"systemd-run", "--pty", "--quiet", "--collect",
		"--unit", Unit(sessionID),
		"--property", "RuntimeMaxSec=14400",
		"--setenv", "TERM=" + Type,
		"--working-directory", "/root",
		"/bin/bash", "-l",
	}
}

// Unit is the transient unit of a session's shell, which stopping it ends.
func Unit(sessionID string) string { return "fastploy-terminal-" + sessionID }
