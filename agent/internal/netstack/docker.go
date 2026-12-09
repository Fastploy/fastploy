package netstack

import (
	"context"
	"fmt"
	"log/slog"
	"strings"
	"time"
)

// Docker keeps Fastploy's traffic through Docker's firewall on a Server that runs Docker.
// Docker's iptables FORWARD chain drops what it does not know, and an accept in Fastploy's own nftables table cannot
// override another table's drop, so the Agent adds its accepts to Docker's DOCKER-USER chain, or to the FORWARD chain
// itself when its policy is DROP and DOCKER-USER is absent. Docker rewrites its rules when it restarts, so Keep checks
// them again every few seconds. Traffic from Docker's bridges into Fastploy's containers is dropped by Fastploy's own
// table, which Docker never touches.
type Docker struct {
	// Run runs iptables with its arguments and answers its output.
	Run func(ctx context.Context, name string, args ...string) ([]byte, error)
}

// dockerComment marks Fastploy's rules in Docker's chains.
const dockerComment = "fastploy"

// dockerRules are Fastploy's accepts: its containers' traffic both ways, and a hub's forwarding over wg0. Fastploy's
// own table decides what else each may do.
var dockerRules = [][]string{
	{"-i", HostPrefix + "+"},
	{"-o", HostPrefix + "+"},
	{"-i", "wg0", "-o", "wg0"},
}

// chain is where Fastploy's accepts go: DOCKER-USER, FORWARD when its policy drops and DOCKER-USER is absent, or ""
// when no iptables rule drops forwarded traffic (no Docker, or no iptables at all).
func (d Docker) chain(ctx context.Context) string {
	if _, err := d.Run(ctx, "iptables", "-w", "-S", "DOCKER-USER"); err == nil {
		return "DOCKER-USER"
	}
	output, err := d.Run(ctx, "iptables", "-w", "-S", "FORWARD")
	if err == nil && strings.Contains(string(output), "-P FORWARD DROP") {
		return "FORWARD"
	}
	return ""
}

func ruleArgs(operation, chain string, rule []string) []string {
	args := append([]string{"-w", operation, chain}, rule...)
	if operation == "-I" {
		args = append([]string{"-w", "-I", chain, "1"}, rule...)
	}
	return append(args, "-m", "comment", "--comment", dockerComment, "-j", "ACCEPT")
}

// Ensure adds each of Fastploy's accepts missing from the chain that needs them, first in it.
func (d Docker) Ensure(ctx context.Context) (added int, err error) {
	chain := d.chain(ctx)
	if chain == "" {
		return 0, nil
	}
	for _, rule := range dockerRules {
		if _, err := d.Run(ctx, "iptables", ruleArgs("-C", chain, rule)...); err == nil {
			continue
		}
		if _, err := d.Run(ctx, "iptables", ruleArgs("-I", chain, rule)...); err != nil {
			return added, fmt.Errorf("Docker's %s chain: %w", chain, err)
		}
		added++
	}
	return added, nil
}

// Remove deletes Fastploy's accepts from both chains (install step 9's uninstall); without iptables there are none.
func (d Docker) Remove(ctx context.Context) {
	for _, chain := range []string{"DOCKER-USER", "FORWARD"} {
		for _, rule := range dockerRules {
			for range 16 {
				if _, err := d.Run(ctx, "iptables", ruleArgs("-D", chain, rule)...); err != nil {
					break
				}
			}
		}
	}
}

// Keep runs Ensure every interval until ctx ends, and logs each time Docker had dropped Fastploy's accepts.
func (d Docker) Keep(ctx context.Context, interval time.Duration) {
	var last error
	for {
		added, err := d.Ensure(ctx)
		switch {
		case err != nil && (last == nil || err.Error() != last.Error()):
			slog.Warn("Fastploy's accepts in Docker's firewall were not added", "error", err)
		case added > 0:
			slog.Info("Fastploy's accepts in Docker's firewall were added again", "rules", added)
		}
		last = err
		select {
		case <-ctx.Done():
			return
		case <-time.After(interval):
		}
	}
}
