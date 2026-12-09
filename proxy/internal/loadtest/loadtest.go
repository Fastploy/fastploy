// Package loadtest sends steady HTTP load through the proxy for the load tests of a target switch and a binary
// upgrade.
package loadtest

import (
	"context"
	"crypto/tls"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptrace"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
)

// Load sends requests at a steady rate until stopped: GETs over kept-alive connections, and GETs and POSTs on a
// new connection each, as browsers and Cloudflare mix them. Every answer that is not 200, and every transport
// error, counts as a failure.
// Load is a running load.
type Load struct {
	rate     int
	dial     func(ctx context.Context) (net.Conn, error)
	url      string
	stop     chan struct{}
	done     sync.WaitGroup
	sent     atomic.Int64
	failures atomic.Int64
	lock     sync.Mutex
	errors   map[string]int
	started  time.Time
}

// Start sends rate requests per second to url over connections from dial.
func Start(t testing.TB, rate int, url string, dial func(ctx context.Context) (net.Conn, error)) *Load {
	t.Helper()

	l := &Load{rate: rate, dial: dial, url: url, stop: make(chan struct{}), errors: map[string]int{}, started: time.Now()}
	transport := func(keepAlive bool) *http.Client {
		return &http.Client{
			Timeout: 10 * time.Second,
			Transport: &http.Transport{
				TLSClientConfig:     &tls.Config{InsecureSkipVerify: true},
				DisableKeepAlives:   !keepAlive,
				MaxIdleConnsPerHost: 64,
				DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
					return l.dial(ctx)
				},
			},
		}
	}
	kept, fresh := transport(true), transport(false)

	ticks := make(chan int64, rate)
	l.done.Go(func() {
		ticker := time.NewTicker(time.Second / time.Duration(rate))
		defer ticker.Stop()
		defer close(ticks)
		var n int64
		for {
			select {
			case <-l.stop:
				return
			case <-ticker.C:
				n++
				select {
				case ticks <- n:
				default:
					l.fail("the load generator fell behind")
				}
			}
		}
	})
	for range 32 {
		l.done.Go(func() {
			for n := range ticks {
				switch n % 4 {
				case 0:
					l.send(fresh, http.MethodPost)
				case 1:
					l.send(fresh, http.MethodGet)
				default:
					l.send(kept, http.MethodGet)
				}
			}
		})
	}
	return l
}

func (l *Load) send(client *http.Client, method string) {
	l.sent.Add(1)
	var body io.Reader
	if method == http.MethodPost {
		body = strings.NewReader("payload")
	}
	req, _ := http.NewRequest(method, l.url, body)
	var conn httptrace.GotConnInfo
	req = req.WithContext(httptrace.WithClientTrace(req.Context(), &httptrace.ClientTrace{
		GotConn: func(info httptrace.GotConnInfo) { conn = info },
	}))
	resp, err := client.Do(req)
	if err != nil {
		l.fail(fmt.Sprintf("%s (reused %t, idle %s, at %s)", err, conn.Reused, conn.IdleTime.Round(time.Millisecond), time.Since(l.started).Round(100*time.Millisecond)))
		return
	}
	_, _ = io.Copy(io.Discard, resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		l.fail(fmt.Sprintf("%s answered %d", method, resp.StatusCode))
	}
}

func (l *Load) fail(reason string) {
	l.failures.Add(1)
	l.lock.Lock()
	l.errors[reason]++
	l.lock.Unlock()
}

// Finish stops the load, logs what it sent, and fails the test on any failure.
func (l *Load) Finish(t testing.TB) {
	t.Helper()

	close(l.stop)
	l.done.Wait()
	elapsed := time.Since(l.started)
	t.Logf("load: %d requests in %s (%.0f per second), %d failures %v", l.sent.Load(), elapsed.Round(time.Millisecond),
		float64(l.sent.Load())/elapsed.Seconds(), l.failures.Load(), l.errors)
	assert.Zero(t, l.failures.Load(), "failures: %v", l.errors)
}
