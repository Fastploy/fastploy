package server

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"time"
)

const (
	healthCheckUserAgent = "fastploy-proxy"
)

var (
	ErrorHealthCheckRequestTimedOut  = errors.New("request timed out")
	ErrorHealthCheckUnexpectedStatus = errors.New("unexpected status")
)

type HealthCheckConsumer interface {
	HealthCheckCompleted(success bool)
}

// Probe is one way of asking a target whether it is up.
type Probe interface {
	Check(ctx context.Context) error
	String() string
}

// HTTPProbe asks for a path and expects a 2xx answer.
type HTTPProbe struct {
	Endpoint *url.URL
	Host     string
	Client   *http.Client
}

func (p *HTTPProbe) String() string { return p.Endpoint.String() }

func (p *HTTPProbe) Check(ctx context.Context) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, p.Endpoint.String(), nil)
	if err != nil {
		return err
	}

	req.Header.Set("User-Agent", healthCheckUserAgent)

	if p.Host != "" {
		req.Host = p.Host
	}

	resp, err := p.Client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()

	_, _ = io.Copy(io.Discard, resp.Body)

	if resp.StatusCode < 200 || resp.StatusCode > 299 {
		return fmt.Errorf("%w (%d)", ErrorHealthCheckUnexpectedStatus, resp.StatusCode)
	}
	return nil
}

// TCPProbe expects the target to accept a connection, for Apps without a health check path.
type TCPProbe struct {
	Address string
	Dialer  *net.Dialer
}

func (p *TCPProbe) String() string { return "tcp://" + p.Address }

func (p *TCPProbe) Check(ctx context.Context) error {
	conn, err := p.Dialer.DialContext(ctx, "tcp", p.Address)
	if err != nil {
		return err
	}
	return conn.Close()
}

type HealthCheck struct {
	consumer HealthCheckConsumer
	probe    Probe
	interval time.Duration
	timeout  time.Duration

	ctx    context.Context
	cancel context.CancelFunc
}

func NewHealthCheck(consumer HealthCheckConsumer, probe Probe, interval time.Duration, timeout time.Duration) *HealthCheck {
	ctx, cancel := context.WithCancel(context.Background())

	hc := &HealthCheck{
		consumer: consumer,
		probe:    probe,
		interval: interval,
		timeout:  timeout,

		ctx:    ctx,
		cancel: cancel,
	}

	go hc.run()
	return hc
}

func (hc *HealthCheck) Close() {
	hc.cancel()
}

func (hc *HealthCheck) run() {
	ticker := time.NewTicker(hc.interval)
	defer ticker.Stop()

	hc.check()

	for {
		select {
		case <-hc.ctx.Done():
			return
		case <-ticker.C:
			hc.check()
		}
	}
}

func (hc *HealthCheck) check() {
	ctx, cancel := context.WithTimeout(hc.ctx, hc.timeout)
	defer cancel()

	err := hc.probe.Check(ctx)
	if hc.ctx.Err() != nil {
		return
	}
	if errors.Is(err, context.DeadlineExceeded) {
		err = ErrorHealthCheckRequestTimedOut
	}
	if err != nil {
		slog.Info("Healthcheck failed", "url", hc.probe.String(), "error", err)
	}

	hc.consumer.HealthCheckCompleted(err == nil)
}
