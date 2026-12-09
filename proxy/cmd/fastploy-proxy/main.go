// Command fastploy-proxy is the HTTP, TLS and TCP ingress of a Server. The Agent controls it through one
// desired-state document on a local unix socket; the proxy saves the document atomically and serves it again after
// any restart, with the control plane reachable or not.
//
// It runs as fastploy-proxy.service, a Type=notify unit with NotifyAccess=all and
// ExecReload=/bin/kill -HUP $MAINPID. SIGHUP upgrades it in place: the process starts the binary at its own path
// again, hands it every listening socket and its TLS session-ticket keys, and once the new process reports ready
// (and names itself the unit's main process), stops accepting and drains for the drain window. SIGTERM and SIGINT
// stop it after the same drain.
package main

import (
	"flag"
	"log/slog"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/fastploy/fastploy/proxy/internal/server"
	"github.com/fastploy/fastploy/proxy/internal/upgrade"
)

const upgradeTimeout = time.Minute

func main() {
	cfg := server.Config{
		ReadHeaderTimeout:  server.DefaultReadHeaderTimeout,
		IdleTimeout:        server.DefaultIdleTimeout,
		RequestBodyTimeout: server.DefaultRequestBodyTimeout,
	}
	flag.StringVar(&cfg.HTTPAddr, "http", ":80", "address of the plain HTTP listener, which redirects to HTTPS")
	flag.StringVar(&cfg.HTTPSAddr, "https", ":443", "address of the HTTPS listener")
	flag.StringVar(&cfg.MetricsAddr, "metrics", "127.0.0.1:9180", "localhost address of /metrics and /stats, empty for none")
	flag.StringVar(&cfg.ControlSocket, "control", "/run/fastploy-proxy/control.sock", "unix socket the Agent sends documents to")
	flag.StringVar(&cfg.StatePath, "state", "/var/lib/fastploy-proxy/proxy.json", "file the applied document is saved in")
	flag.StringVar(&cfg.TCPBind, "tcp-bind", "", "address TCP routes listen on, empty for every address")
	flag.Parse()

	slog.SetDefault(slog.New(slog.NewJSONHandler(os.Stdout, nil)))

	// The path is read now: once the binary is replaced, /proc/self/exe names the deleted file.
	executable, err := os.Executable()
	if err != nil {
		fail("Cannot find the proxy's own binary", err)
	}

	upgrader, err := upgrade.New()
	if err != nil {
		fail("Cannot read what the previous process handed over", err)
	}

	proxy := server.New(cfg, upgrader)
	if err := proxy.Start(); err != nil {
		fail("Cannot start", err)
	}
	if err := upgrader.Ready(); err != nil {
		slog.Warn("Cannot tell the previous process this one is ready", "error", err)
	}
	if err := upgrade.NotifyReady(upgrader.HasParent()); err != nil {
		slog.Warn("Cannot notify systemd", "error", err)
	}

	signals := make(chan os.Signal, 1)
	signal.Notify(signals, syscall.SIGHUP, syscall.SIGTERM, syscall.SIGINT)
	for sig := range signals {
		if sig != syscall.SIGHUP {
			_ = upgrade.Notify("STOPPING=1")
			break
		}
		_ = upgrade.Notify("RELOADING=1")
		process, err := upgrader.Upgrade(executable, os.Args[1:], proxy.TicketKeys(), upgradeTimeout)
		if err != nil {
			slog.Error("Upgrade failed; this process keeps serving", "error", err)
			_ = upgrade.Notify("READY=1")
			continue
		}
		slog.Info("Upgraded; draining", "pid", process.Pid)
		break
	}

	proxy.Shutdown()
}

func fail(message string, err error) {
	slog.Error(message, "error", err)
	os.Exit(1)
}
