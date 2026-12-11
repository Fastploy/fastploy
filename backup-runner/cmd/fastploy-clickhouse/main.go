// SPDX-License-Identifier: Apache-2.0

// Command fastploy-clickhouse is the backup runner's ClickHouse client: dump writes a server's databases to
// standard output, restore reads a dump from standard input, and report and size print what a server holds.
package main

import (
	"context"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"syscall"

	"github.com/fastploy/fastploy/backup-runner/internal/clickhouse"
)

func main() {
	if len(os.Args) < 2 {
		fmt.Fprintln(os.Stderr, "usage: fastploy-clickhouse dump|restore|report|size -config FILE")
		os.Exit(2)
	}
	flags := flag.NewFlagSet(os.Args[1], flag.ExitOnError)
	config := flags.String("config", "", "the connection file the backup runner wrote")
	_ = flags.Parse(os.Args[2:])
	if err := execute(os.Args[1], *config); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func execute(action, config string) error {
	client, err := clickhouse.LoadClient(config)
	if err != nil {
		return err
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	switch action {
	case "dump":
		return clickhouse.Dump(ctx, client, os.Stdout)
	case "restore":
		return clickhouse.Restore(ctx, client, os.Stdin)
	case "report":
		return clickhouse.Report(ctx, client, os.Stdout)
	case "size":
		return clickhouse.Size(ctx, client, os.Stdout)
	}
	return fmt.Errorf("unknown action %q", action)
}
