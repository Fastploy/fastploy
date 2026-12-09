//go:build linux

package terminal

import (
	"errors"
	"os"
	"strings"
	"testing"
	"time"
)

func readAll(t *testing.T, shell Shell) string {
	t.Helper()
	var output strings.Builder
	done := make(chan struct{})
	go func() {
		defer close(done)
		buffer := make([]byte, 4096)
		for {
			n, err := shell.Read(buffer)
			output.Write(buffer[:n])
			if err != nil {
				if !errors.Is(err, ErrShellExited) {
					t.Errorf("read: %v", err)
				}
				return
			}
		}
	}()
	select {
	case <-done:
	case <-time.After(20 * time.Second):
		t.Fatal("the shell did not exit")
	}
	return output.String()
}

func TestStartInPTYGivesTheProgramATerminalOfTheRequestedSize(t *testing.T) {
	shell, err := StartInPTY([]string{"/bin/sh", "-c", "read line; stty size; echo got:$line"}, os.Environ())
	if err != nil {
		t.Fatal(err)
	}
	defer shell.Close()
	if err := shell.Resize(100, 30); err != nil {
		t.Fatal(err)
	}
	if _, err := shell.Write([]byte("hello\n")); err != nil {
		t.Fatal(err)
	}
	output := readAll(t, shell)
	if !strings.Contains(output, "30 100") || !strings.Contains(output, "got:hello") {
		t.Fatalf("output = %q", output)
	}
}

func TestStartInPTYRefusesAMissingProgram(t *testing.T) {
	if _, err := StartInPTY([]string{"/nonexistent/shell"}, nil); err == nil {
		t.Fatal("started a program that does not exist")
	}
}

// Run on a real Server with FASTPLOY_TEST_SYSTEMD_PTY=1: the shell the Server terminal opens, through
// systemd-run's own pseudo-terminal, sees the size set on the Agent's.
func TestTerminalCommandThroughSystemdRun(t *testing.T) {
	if os.Getenv("FASTPLOY_TEST_SYSTEMD_PTY") != "1" {
		t.Skip("needs systemd and root")
	}
	argv := Command("test-" + time.Now().Format("150405"))
	argv[len(argv)-2], argv[len(argv)-1] = "/bin/sh", "-c"
	argv = append(argv, "sleep 1; stty size; test -r /root && echo root-visible; id -u")
	shell, err := StartInPTY(argv, os.Environ())
	if err != nil {
		t.Fatal(err)
	}
	defer shell.Close()
	if err := shell.Resize(132, 43); err != nil {
		t.Fatal(err)
	}
	output := readAll(t, shell)
	for _, want := range []string{"43 132", "root-visible", "0"} {
		if !strings.Contains(output, want) {
			t.Fatalf("output lacks %q:\n%s", want, output)
		}
	}
}
