package main

import (
	"fmt"
	"log/slog"
	"os"
	"strings"
)

var (
	version = "dev"
	// commit is the build's Git commit; the release build has no repository to read it from yet.
	commit = "0000000"
)

func main() {
	if len(os.Args) == 2 && os.Args[1] == "--version" {
		fmt.Println(version)
		return
	}
	// The Agent on an enrolled Server, and the modes it starts as transient systemd units,
	// outside its own sandbox.
	if mode, ok := serverMode(os.Args[1:]); ok {
		mode()
		return
	}
	if len(os.Args) >= 2 && len(os.Args) <= 3 && os.Args[1] == "supervise-update" {
		superviseUpdate(append(os.Args[2:], "")[0])
		return
	}
	fmt.Fprintf(os.Stderr, "unknown command %q; run `fastploy-agent install` or `fastploy-agent run`\n",
		strings.Join(os.Args[1:], " "))
	os.Exit(2)
}

func envOr(name, fallback string) string {
	if value := os.Getenv(name); value != "" {
		return value
	}
	return fallback
}

func fatal(message string, err error) {
	slog.Error(message, "error", err)
	os.Exit(1)
}
