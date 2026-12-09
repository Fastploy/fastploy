package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/netip"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/fastploy/fastploy/agent/internal/gateway"
)

func main() {
	os.Exit(run())
}

func run() int {
	trusted, err := trustedProxies(os.Getenv("FP_AGENT_GATEWAY_TRUSTED_PROXIES"), procRoutes)
	if err != nil {
		slog.Error("invalid gateway configuration", "error", err)
		return 1
	}
	config := gateway.Config{
		AppUpstreamURL: envOr("FP_APP_UPSTREAM_URL", "http://127.0.0.1:3851"),
		GatewayKey:     os.Getenv("FP_AGENT_GATEWAY_KEY"),
		// Where the API reaches this gateway to close a session on it. With one gateway, that is the URL the API
		// and the worker already use; each of several gateways names its own.
		InstanceURL: envOr("FP_AGENT_GATEWAY_INSTANCE_URL", os.Getenv("FP_AGENT_GATEWAY_INTERNAL_URL")),
		// Protocol 1's requests come to agents.<platform domain>; the dashboard's origin shares this listener.
		AgentsHost: agentsHost(os.Getenv("FP_PLATFORM_DOMAIN")),
		// Besides Cloudflare's own ranges, whose CF-Connecting-IP the gateway takes: cloudflared, through Docker.
		TrustedProxies: trusted,
	}
	server, err := gateway.New(config)
	if err != nil {
		slog.Error("invalid gateway configuration", "error", err)
		return 1
	}
	publicServer := hardenedServer(envOr("FP_GATEWAY_LISTEN_ADDRESS", ":3850"), server.PublicHandler())
	internalServer := hardenedServer(envOr("FP_GATEWAY_INTERNAL_LISTEN_ADDRESS", "127.0.0.1:3901"), server.InternalHandler())

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	if os.Getenv("FP_AGENT_GATEWAY_PARENT_PIPE") == "true" {
		go func() {
			_, _ = io.Copy(io.Discard, os.Stdin)
			stop()
		}()
	}
	errorsChannel := make(chan error, 2)
	go serve(publicServer, "public", errorsChannel)
	go serve(internalServer, "internal", errorsChannel)
	go server.Run(ctx)

	exitCode := 0
	select {
	case <-ctx.Done():
		slog.Info("shutting down Agent gateway")
	case err := <-errorsChannel:
		exitCode = 1
		slog.Error("Agent gateway stopped", "error", err)
		stop()
	}
	shutdownContext, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	// Upgrades still being decided finish first; then every session is closed and reported ended.
	_ = publicServer.Shutdown(shutdownContext)
	server.Close()
	_ = internalServer.Shutdown(shutdownContext)
	return exitCode
}

func hardenedServer(address string, handler http.Handler) *http.Server {
	return &http.Server{
		Addr:              address,
		Handler:           handler,
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       90 * time.Second,
		MaxHeaderBytes:    32 << 10,
	}
}

func serve(server *http.Server, name string, result chan<- error) {
	slog.Info("starting Agent gateway listener", "name", name, "address", server.Addr)
	if err := server.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		result <- err
	}
}

// trustedProxies reads FP_AGENT_GATEWAY_TRUSTED_PROXIES: CIDRs separated by commas, and `default-gateway`, the
// container's default route's gateway as a /32, which is where Docker's published port brings cloudflared from.
func trustedProxies(value string, routes func() ([]byte, error)) ([]netip.Prefix, error) {
	out := []netip.Prefix{}
	for entry := range strings.SplitSeq(value, ",") {
		entry = strings.TrimSpace(entry)
		switch entry {
		case "":
			continue
		case "default-gateway":
			gateway, err := defaultGateway(routes)
			if err != nil {
				return nil, fmt.Errorf("FP_AGENT_GATEWAY_TRUSTED_PROXIES: the default gateway: %w", err)
			}
			out = append(out, netip.PrefixFrom(gateway, 32))
			continue
		}
		prefix, err := netip.ParsePrefix(entry)
		if err != nil {
			return nil, fmt.Errorf("FP_AGENT_GATEWAY_TRUSTED_PROXIES: %q is not a CIDR or default-gateway", entry)
		}
		out = append(out, prefix.Masked())
	}
	return out, nil
}

// defaultGateway reads /proc/net/route's default route (destination 0): its gateway, in little-endian hexadecimal.
func defaultGateway(routes func() ([]byte, error)) (netip.Addr, error) {
	table, err := routes()
	if err != nil {
		return netip.Addr{}, err
	}
	for line := range strings.SplitSeq(string(table), "\n") {
		fields := strings.Fields(line)
		if len(fields) < 3 || fields[1] != "00000000" {
			continue
		}
		value, err := strconv.ParseUint(fields[2], 16, 32)
		if err != nil || value == 0 {
			continue
		}
		return netip.AddrFrom4([4]byte{byte(value), byte(value >> 8), byte(value >> 16), byte(value >> 24)}), nil
	}
	return netip.Addr{}, errors.New("no default route")
}

func procRoutes() ([]byte, error) { return os.ReadFile("/proc/net/route") }

func agentsHost(domain string) string {
	if domain == "" {
		return ""
	}
	return "agents." + domain
}

func envOr(name, fallback string) string {
	if value := os.Getenv(name); value != "" {
		return value
	}
	return fallback
}
