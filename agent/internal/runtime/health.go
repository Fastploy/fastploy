package runtime

import (
	"bytes"
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

// probeBodyBytes is how much of a failing HTTP check's answer, or a failing command's output, the failure carries.
const probeBodyBytes = 512

type check func(ctx context.Context) error

// Checks runs the probes of a container: HTTP and TCP inside its network namespace, commands through exec.
type Checks struct {
	// Dial opens a TCP connection to address inside the network namespace of the process pid.
	Dial    func(ctx context.Context, pid int, address string) (net.Conn, error)
	Runtime Runtime
	// Ports are the TCP ports the process pid listens on, named in a failure.
	Ports func(pid int) []int
}

// For is the check a probe describes, for the container id whose init process is pid.
func (c Checks) For(id string, pid int, probe v1.Probe) check {
	switch {
	case probe.HTTP != nil:
		return func(ctx context.Context) error { return c.http(ctx, pid, *probe.HTTP) }
	case probe.TCP != nil:
		return func(ctx context.Context) error { return c.tcp(ctx, pid, probe.TCP.Port) }
	case probe.Command != nil:
		return func(ctx context.Context) error { return c.command(ctx, id, *probe.Command) }
	}
	return func(context.Context) error { return errors.New("the check has nothing to run") }
}

func (c Checks) dialError(pid, port int, err error) error {
	listening := c.Ports(pid)
	if len(listening) == 0 {
		return fmt.Errorf("nothing answers on port %d (%w); the container listens on no TCP port", port, err)
	}
	names := make([]string, len(listening))
	for i, p := range listening {
		names[i] = strconv.Itoa(p)
	}
	return fmt.Errorf("nothing answers on port %d (%w); the container listens on %s", port, err,
		strings.Join(names, ", "))
}

func (c Checks) tcp(ctx context.Context, pid, port int) error {
	conn, err := c.Dial(ctx, pid, net.JoinHostPort("127.0.0.1", strconv.Itoa(port)))
	if err != nil {
		return c.dialError(pid, port, err)
	}
	return conn.Close()
}

func (c Checks) http(ctx context.Context, pid int, probe v1.HTTPProbe) error {
	var (
		dialMu  sync.Mutex
		dialErr error
	)
	client := http.Client{
		Transport: &http.Transport{
			DisableKeepAlives: true,
			DialContext: func(ctx context.Context, _, address string) (net.Conn, error) {
				conn, err := c.Dial(ctx, pid, address)
				dialMu.Lock()
				dialErr = err
				dialMu.Unlock()
				return conn, err
			},
		},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	scheme := "http://"
	if probe.HTTPS {
		// The check asks whether the App answers, not whether its certificate is trusted.
		client.Transport.(*http.Transport).TLSClientConfig = &tls.Config{InsecureSkipVerify: true}
		scheme = "https://"
	}
	url := scheme + net.JoinHostPort("127.0.0.1", strconv.Itoa(probe.Port)) + probe.Path
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return err
	}
	request.Header.Set("User-Agent", "Fastploy-Check/1")
	for _, header := range probe.Headers {
		if strings.EqualFold(header.Name, "Host") {
			request.Host = header.Value
			continue
		}
		request.Header.Set(header.Name, header.Value)
	}
	response, err := client.Do(request)
	dialMu.Lock()
	failedDial := dialErr
	dialMu.Unlock()
	if failedDial != nil {
		return c.dialError(pid, probe.Port, failedDial)
	}
	if err != nil {
		return fmt.Errorf("GET %s on port %d: %w", probe.Path, probe.Port, err)
	}
	defer response.Body.Close()
	if response.StatusCode >= 200 && response.StatusCode < 400 {
		return nil
	}
	body, _ := io.ReadAll(io.LimitReader(response.Body, probeBodyBytes))
	return fmt.Errorf("GET %s on port %d answered %d: %s", probe.Path, probe.Port, response.StatusCode,
		strings.TrimSpace(strings.ToValidUTF8(string(body), "")))
}

func (c Checks) command(ctx context.Context, id string, command []string) error {
	output := &limitedBuffer{limit: probeBodyBytes}
	process, err := c.Runtime.Exec(ctx, id, ExecProcess{Command: command, Stdout: output, Stderr: output})
	if err != nil {
		return fmt.Errorf("%s could not run: %w", command[0], err)
	}
	code, err := process.Wait(ctx)
	if err != nil {
		_ = process.Kill(context.WithoutCancel(ctx))
		return fmt.Errorf("%s did not finish: %w", command[0], err)
	}
	if code != 0 {
		return fmt.Errorf("%s exited with code %d: %s", command[0], code, strings.TrimSpace(output.String()))
	}
	return nil
}

// limitedBuffer keeps the first limit bytes written to it. An exec's stdout and stderr copiers write to one buffer at
// once, so writes hold a lock. The bytes.Buffer is a field, not embedded: embedded, its ReadFrom and WriteString
// would let io.Copy bypass Write, its limit and its lock.
type limitedBuffer struct {
	mu     sync.Mutex
	buffer bytes.Buffer
	limit  int
}

func (b *limitedBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if room := b.limit - b.buffer.Len(); room > 0 {
		b.buffer.Write(p[:min(room, len(p))])
	}
	return len(p), nil
}

func (b *limitedBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buffer.String()
}

// sleep waits d, or answers false when ctx ends first.
func sleep(ctx context.Context, d time.Duration) bool { return sleepUntil(ctx, d, nil) }

// sleepUntil is sleep that also ends once early closes.
func sleepUntil(ctx context.Context, d time.Duration, early <-chan struct{}) bool {
	if d <= 0 {
		return ctx.Err() == nil
	}
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-timer.C:
		return true
	case <-early:
		return true
	}
}

func seconds(n int) time.Duration { return time.Duration(n) * time.Second }

func once(ctx context.Context, probe v1.Probe, run check) error {
	ctx, cancel := context.WithTimeout(ctx, seconds(probe.TimeoutSeconds))
	defer cancel()
	err := run(ctx)
	if err != nil && errors.Is(ctx.Err(), context.DeadlineExceeded) {
		return fmt.Errorf("no answer within %ds: %w", probe.TimeoutSeconds, err)
	}
	return err
}

const (
	// startingLook and startingFor space the looks between a starting container's checks: a database that answers after
	// a second serves then, not at the check five seconds later.
	startingLook = 500 * time.Millisecond
	startingFor  = 30 * time.Second
)

// awaitPeriod waits until the next check is due, and answers false when ctx ends first. While a container starts, until
// startingUntil, it also looks in between and answers passed at the first pass, but for a check that has to pass more
// than once. What fails in between counts for nothing, so the thresholds keep their time.
func awaitPeriod(ctx context.Context, probe v1.Probe, run check, startingUntil time.Time) (passed, going bool) {
	due := time.Now().Add(seconds(probe.PeriodSeconds))
	if probe.SuccessThreshold > 1 {
		startingUntil = time.Time{}
	}
	between, cancel := context.WithDeadline(ctx, due)
	defer cancel()
	for time.Now().Before(startingUntil) && time.Until(due) > startingLook {
		if !sleep(between, startingLook) {
			break
		}
		if once(between, probe, run) == nil {
			return true, ctx.Err() == nil
		}
	}
	return false, sleep(ctx, time.Until(due))
}

// awaitStartup runs the startup check until it passes SuccessThreshold times in a row (nil) or fails FailureThreshold
// times in a row (the last failure), and calls failed with each failure meanwhile. It answers ctx's error when ctx ends
// first.
func awaitStartup(ctx context.Context, probe v1.Probe, run check, failed func(error)) error {
	if !sleep(ctx, seconds(probe.InitialDelaySeconds)) {
		return ctx.Err()
	}
	passes, failures := 0, 0
	startingUntil := time.Now().Add(startingFor)
	for {
		err := once(ctx, probe, run)
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if err == nil {
			failures = 0
			if passes++; passes >= probe.SuccessThreshold {
				return nil
			}
		} else {
			passes = 0
			if failures++; failures >= probe.FailureThreshold {
				return err
			}
			failed(err)
		}
		if passed, going := awaitPeriod(ctx, probe, run, startingUntil); !going {
			return ctx.Err()
		} else if passed {
			return nil
		}
	}
}

// watchReadiness runs the readiness check until ctx ends, starting from ready, and calls set at each change: ready after
// SuccessThreshold passes in a row, not ready after FailureThreshold failures in a row, with the last failure. While it
// stays not ready, a failure that says something else is reported too, so the control plane reads the current reason,
// such as the ports an App opened since.
func watchReadiness(ctx context.Context, probe v1.Probe, run check, ready bool, set func(ready bool, err error)) {
	if !sleep(ctx, seconds(probe.InitialDelaySeconds)) {
		return
	}
	passes, failures, reported := 0, 0, ""
	var startingUntil time.Time
	if !ready {
		startingUntil = time.Now().Add(startingFor)
	}
	for {
		err := once(ctx, probe, run)
		if ctx.Err() != nil {
			return
		}
		if err == nil {
			failures = 0
			if passes++; passes >= probe.SuccessThreshold && !ready {
				ready, startingUntil = true, time.Time{}
				set(true, nil)
			}
		} else {
			passes = 0
			failures++
			changed := ready || failures == probe.FailureThreshold || err.Error() != reported
			if failures >= probe.FailureThreshold && changed {
				ready, reported = false, err.Error()
				set(false, err)
			}
		}
		passed, going := awaitPeriod(ctx, probe, run, startingUntil)
		if !going {
			return
		}
		if passed {
			ready, failures, startingUntil = true, 0, time.Time{}
			set(true, nil)
		}
	}
}
