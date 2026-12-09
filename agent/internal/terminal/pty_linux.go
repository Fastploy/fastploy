//go:build linux

package terminal

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"syscall"

	"golang.org/x/sys/unix"
)

// ptyShell is a program running in a pseudo-terminal this Agent owns.
type ptyShell struct {
	master  *os.File
	command *exec.Cmd
}

// StartInPTY starts argv with a new pseudo-terminal as its controlling terminal and standard streams.
func StartInPTY(argv []string, env []string) (Shell, error) {
	master, err := os.OpenFile("/dev/ptmx", os.O_RDWR|syscall.O_NOCTTY|syscall.O_CLOEXEC, 0)
	if err != nil {
		return nil, err
	}
	slave, err := openReplica(master)
	if err != nil {
		_ = master.Close()
		return nil, err
	}
	defer slave.Close()
	command := exec.Command(argv[0], argv[1:]...)
	command.Stdin, command.Stdout, command.Stderr = slave, slave, slave
	command.Env = env
	command.SysProcAttr = &syscall.SysProcAttr{Setsid: true, Setctty: true, Ctty: 0}
	if err := command.Start(); err != nil {
		_ = master.Close()
		return nil, err
	}
	return &ptyShell{master: master, command: command}, nil
}

func openReplica(master *os.File) (*os.File, error) {
	fd := int(master.Fd())
	if err := unix.IoctlSetPointerInt(fd, unix.TIOCSPTLCK, 0); err != nil {
		return nil, fmt.Errorf("unlock pseudo-terminal: %w", err)
	}
	number, err := unix.IoctlGetUint32(fd, unix.TIOCGPTN)
	if err != nil {
		return nil, fmt.Errorf("name pseudo-terminal: %w", err)
	}
	return os.OpenFile(fmt.Sprintf("/dev/pts/%d", number), os.O_RDWR|syscall.O_NOCTTY, 0)
}

func (s *ptyShell) Read(buffer []byte) (int, error) {
	n, err := s.master.Read(buffer)
	// The kernel reports a pseudo-terminal whose program exited as EIO rather than end of file.
	if errors.Is(err, syscall.EIO) {
		return n, ErrShellExited
	}
	return n, err
}

func (s *ptyShell) Write(data []byte) (int, error) { return s.master.Write(data) }

func (s *ptyShell) Resize(cols, rows uint16) error {
	return unix.IoctlSetWinsize(int(s.master.Fd()), unix.TIOCSWINSZ, &unix.Winsize{Col: cols, Row: rows})
}

// Close ends the program and its process group and releases the pseudo-terminal.
func (s *ptyShell) Close() error {
	if s.command.Process != nil {
		_ = syscall.Kill(-s.command.Process.Pid, syscall.SIGHUP)
	}
	err := s.master.Close()
	_ = s.command.Wait()
	return err
}
