package runtime

import (
	"bufio"
	"context"
	"os/exec"
	"strings"
	"testing"
)

// A check that hangs is a shell waiting for its own child: the shell must see the child end.
func TestAKilledShellLeavesNoProcessOfItsOwn(t *testing.T) {
	shell := exec.Command("sh", "-c", "(sleep 60 & echo started; wait) | cat; echo over")
	output, err := shell.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := shell.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = shell.Process.Kill() }()
	lines := bufio.NewScanner(output)
	if !lines.Scan() || lines.Text() != "started" {
		t.Fatalf("the shell said %q", lines.Text())
	}
	if found := descendants("/proc", shell.Process.Pid); len(found) < 3 {
		t.Fatalf("the shell's processes %v", found)
	}
	killDescendants(context.Background(), "/proc", shell.Process.Pid)
	if found := descendants("/proc", shell.Process.Pid); len(found) != 0 {
		t.Fatalf("%v outlived it", found)
	}
	if !lines.Scan() || !strings.Contains(lines.Text(), "over") {
		t.Fatal("the shell did not see its child end")
	}
}
