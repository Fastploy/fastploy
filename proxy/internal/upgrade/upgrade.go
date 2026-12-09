// Package upgrade replaces the running proxy with a new binary without dropping a connection, the tableflip way:
// the running process starts the new one and hands it every listening socket. The new process accepts on the same
// sockets, tells systemd it is the unit's main process, and signals the old one, which only then stops accepting
// and drains. No connection waits in an unserved backlog, since one of the two processes accepts at every moment,
// and nothing relies on SO_REUSEPORT.
package upgrade

import (
	"bufio"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

const (
	envListeners = "FASTPLOY_PROXY_LISTENERS"
	envReady     = "FASTPLOY_PROXY_READY_FD"
	envData      = "FASTPLOY_PROXY_DATA_FD"

	// firstExtraFD is the descriptor of a child's first ExtraFiles entry.
	firstExtraFD = 3
)

var ErrUpgradeInProgress = errors.New("an upgrade is already in progress")

// Upgrader owns the process's listeners by name: inherited from a parent, or opened fresh.
type Upgrader struct {
	lock      sync.Mutex
	inherited map[string]*os.File
	listeners map[string]net.Listener
	ready     *os.File
	data      []byte
	upgrading bool
}

// New reads what a parent process handed over, if any.
func New() (*Upgrader, error) {
	u := &Upgrader{inherited: map[string]*os.File{}, listeners: map[string]net.Listener{}}
	if names := os.Getenv(envListeners); names != "" {
		for i, name := range strings.Split(names, ",") {
			u.inherited[name] = os.NewFile(uintptr(firstExtraFD+i), name)
		}
	}
	if fd, err := strconv.Atoi(os.Getenv(envReady)); err == nil {
		u.ready = os.NewFile(uintptr(fd), "ready")
	}
	if fd, err := strconv.Atoi(os.Getenv(envData)); err == nil {
		file := os.NewFile(uintptr(fd), "data")
		data, err := io.ReadAll(file)
		file.Close()
		if err != nil {
			return nil, fmt.Errorf("reading the parent's data: %w", err)
		}
		u.data = data
	}
	for _, name := range []string{envListeners, envReady, envData} {
		os.Unsetenv(name)
	}
	return u, nil
}

// HasParent reports whether this process was started by an upgrade.
func (u *Upgrader) HasParent() bool {
	return u.ready != nil
}

// Data is what the parent passed along, such as TLS session-ticket keys; nil without a parent.
func (u *Upgrader) Data() []byte {
	return u.data
}

// Listen returns the listener named name: the parent's when it handed one over, otherwise a new one.
func (u *Upgrader) Listen(name, network, address string) (net.Listener, error) {
	u.lock.Lock()
	defer u.lock.Unlock()

	listener, err := u.inheritedListener(name)
	if err != nil {
		return nil, err
	}
	if listener == nil {
		if network == "unix" {
			// A socket file left by a process that stopped; a live one would have been inherited.
			_ = os.Remove(address)
		}
		listener, err = net.Listen(network, address)
		if err != nil {
			return nil, err
		}
	}
	if unix, ok := listener.(*net.UnixListener); ok {
		// The socket file must outlive this process: the next one accepts on it.
		unix.SetUnlinkOnClose(false)
	}
	u.listeners[name] = listener
	return listener, nil
}

func (u *Upgrader) inheritedListener(name string) (net.Listener, error) {
	file := u.inherited[name]
	if file == nil {
		return nil, nil
	}
	delete(u.inherited, name)
	defer file.Close()
	listener, err := net.FileListener(file)
	if err != nil {
		return nil, fmt.Errorf("inherited listener %s: %w", name, err)
	}
	return listener, nil
}

// Forget drops a listener that was closed, such as a database port no route uses any more.
func (u *Upgrader) Forget(name string) {
	u.lock.Lock()
	defer u.lock.Unlock()

	delete(u.listeners, name)
}

// CloseUnused closes inherited listeners nothing asked for, once the new process is set up.
func (u *Upgrader) CloseUnused() {
	u.lock.Lock()
	defer u.lock.Unlock()

	for name, file := range u.inherited {
		file.Close()
		delete(u.inherited, name)
	}
}

// Ready tells the parent, if there is one, that this process accepts on every socket now.
func (u *Upgrader) Ready() error {
	if u.ready == nil {
		return nil
	}
	defer func() {
		u.ready.Close()
		u.ready = nil
	}()
	_, err := u.ready.WriteString(strconv.Itoa(os.Getpid()) + "\n")
	return err
}

// Upgrade starts executable with args and every listener, passes it data, and waits until it reports ready or
// timeout passes. On success the caller stops accepting and drains; on failure the new process is killed and the
// caller carries on serving.
//
// The new process is started with syscall.ForkExec and the listeners' own descriptors. os/exec would pass them
// through os.File.Fd, which puts the shared socket into blocking mode: this process's accept would then block in
// the kernel, survive the listener's Close, and take a connection after this process stopped serving.
func (u *Upgrader) Upgrade(executable string, args []string, data []byte, timeout time.Duration) (*os.Process, error) {
	u.lock.Lock()
	defer u.lock.Unlock()
	if u.upgrading {
		return nil, ErrUpgradeInProgress
	}

	readyRead, readyWrite, err := os.Pipe()
	if err != nil {
		return nil, err
	}
	defer readyRead.Close()
	dataRead, dataWrite, err := os.Pipe()
	if err != nil {
		readyWrite.Close()
		return nil, err
	}

	pid, err := u.start(executable, args, readyWrite, dataRead)
	readyWrite.Close()
	dataRead.Close()
	if err != nil {
		dataWrite.Close()
		return nil, err
	}
	process, err := os.FindProcess(pid)
	if err != nil {
		dataWrite.Close()
		return nil, err
	}

	u.upgrading = true
	u.lock.Unlock()
	defer func() {
		u.lock.Lock()
		u.upgrading = false
	}()

	_, writeErr := dataWrite.Write(data)
	dataWrite.Close()
	if writeErr == nil {
		writeErr = waitReady(readyRead, pid, timeout)
	}
	if writeErr != nil {
		_ = process.Kill()
		_, _ = process.Wait()
		return nil, writeErr
	}
	// The new process outlives this one; reap it if this one is still around when it exits.
	go func() { _, _ = process.Wait() }()
	return process, nil
}

// start forks and executes the new process with the listeners from descriptor 3 on, then the two pipes.
func (u *Upgrader) start(executable string, args []string, readyWrite, dataRead *os.File) (int, error) {
	names := make([]string, 0, len(u.listeners))
	for name := range u.listeners {
		names = append(names, name)
	}
	slices.Sort(names)

	files := []uintptr{os.Stdin.Fd(), os.Stdout.Fd(), os.Stderr.Fd()}
	for _, name := range names {
		fd, err := rawFD(u.listeners[name])
		if err != nil {
			return 0, fmt.Errorf("listener %s: %w", name, err)
		}
		files = append(files, fd)
	}
	files = append(files, readyWrite.Fd(), dataRead.Fd())

	env := append(os.Environ(),
		envListeners+"="+strings.Join(names, ","),
		envReady+"="+strconv.Itoa(firstExtraFD+len(names)),
		envData+"="+strconv.Itoa(firstExtraFD+len(names)+1),
	)
	return syscall.ForkExec(executable, append([]string{executable}, args...), &syscall.ProcAttr{Env: env, Files: files})
}

// rawFD is a listener's descriptor, read without changing its mode.
func rawFD(listener net.Listener) (uintptr, error) {
	withConn, ok := listener.(syscall.Conn)
	if !ok {
		return 0, errors.New("cannot be handed over")
	}
	raw, err := withConn.SyscallConn()
	if err != nil {
		return 0, err
	}
	var descriptor uintptr
	err = raw.Control(func(fd uintptr) { descriptor = fd })
	return descriptor, err
}

func waitReady(readyRead *os.File, pid int, timeout time.Duration) error {
	result := make(chan error, 1)
	go func() {
		line, err := bufio.NewReader(readyRead).ReadString('\n')
		if err != nil {
			result <- fmt.Errorf("the new process exited before it was ready: %w", err)
			return
		}
		if got, err := strconv.Atoi(strings.TrimSpace(line)); err != nil || got != pid {
			result <- fmt.Errorf("the new process reported %q", strings.TrimSpace(line))
			return
		}
		result <- nil
	}()
	select {
	case err := <-result:
		return err
	case <-time.After(timeout):
		return fmt.Errorf("the new process was not ready within %s", timeout)
	}
}

// Addr is the address of the listener named name, empty when there is none.
func (u *Upgrader) Addr(name string) string {
	u.lock.Lock()
	defer u.lock.Unlock()

	if listener := u.listeners[name]; listener != nil {
		return listener.Addr().String()
	}
	return ""
}
