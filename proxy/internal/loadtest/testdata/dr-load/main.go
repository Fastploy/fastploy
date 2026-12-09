// Command dr-load is the load generator of the traffic drill (tools/drills/dr-traffic.sh). It sends requests at
// a steady rate to one hostname over HTTPS, at an address given apart from DNS, and keeps WebSockets open there, until
// it gets SIGTERM or SIGINT; then it prints one JSON summary. Of the requests, eight in ten are GETs over kept-alive
// connections, one a GET and one a POST on a new connection each, as browsers and Cloudflare mix them; every answer
// that is not 200, and every transport error, is a failure. Each WebSocket sends a message every second and expects it
// back (the echo server's first message, which names its Replica, is read apart); when the server closes it, its
// lifetime and whether it echoed up to its close are recorded, and a new one opens; a close without a close frame
// (EOF), as the proxy ends a drained target's WebSockets, counts as a close too. It lives under testdata, so it
// never ships.
//
//	dr-load -url https://web.example/ -connect 203.0.113.5:443 -ca ca.pem -rate 200 -websockets 20
package main

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"slices"
	"sync"
	"syscall"
	"time"

	"github.com/coder/websocket"
)

type summary struct {
	Requests int64          `json:"requests"`
	Failures int64          `json:"failures"`
	Reasons  map[string]int `json:"reasons"`
	// FailedAt counts the failures by the second they started in, so they can be laid against the deploys.
	FailedAt   map[string]int `json:"failedAt"`
	Seconds    float64        `json:"seconds"`
	P50Ms      float64        `json:"p50Ms"`
	P99Ms      float64        `json:"p99Ms"`
	MaxMs      float64        `json:"maxMs"`
	WebSockets wsSummary      `json:"webSockets"`
}

type wsSummary struct {
	Opened int `json:"opened"`
	// Closed lists every WebSocket the server closed: when, after how long, and whether it echoed until then.
	Closed []wsClose `json:"closed"`
	// Failed counts dials refused and echoes lost while the WebSocket stayed open.
	Failed  int            `json:"failed"`
	Reasons map[string]int `json:"reasons"`
}

type wsClose struct {
	Replica     string    `json:"replica"`
	OpenedAt    time.Time `json:"openedAt"`
	ClosedAt    time.Time `json:"closedAt"`
	LastEchoAt  time.Time `json:"lastEchoAt"`
	CloseStatus int       `json:"closeStatus"`
}

type recorder struct {
	lock      sync.Mutex
	requests  int64
	failures  int64
	reasons   map[string]int
	failedAt  map[string]int
	latencies []time.Duration
	ws        wsSummary
}

func (r *recorder) request(started time.Time, failure string) {
	took := time.Since(started)
	r.lock.Lock()
	defer r.lock.Unlock()
	r.requests++
	r.latencies = append(r.latencies, took)
	if failure != "" {
		r.failures++
		r.reasons[failure]++
		r.failedAt[started.UTC().Format(time.TimeOnly)]++
	}
}

func (r *recorder) wsFailed(reason string) {
	r.lock.Lock()
	defer r.lock.Unlock()
	r.ws.Failed++
	r.ws.Reasons[reason]++
}

func main() {
	target := flag.String("url", "", "the URL to load, https://<hostname>/")
	connect := flag.String("connect", "", "the address:port to connect to instead of the hostname's")
	caFile := flag.String("ca", "", "the PEM certificate authority the hostname's certificate is checked against")
	rate := flag.Int("rate", 200, "requests per second")
	sockets := flag.Int("websockets", 20, "WebSockets kept open")
	flag.Parse()
	parsed, err := url.Parse(*target)
	if err != nil || *connect == "" {
		log.Fatal("dr-load needs -url and -connect")
	}
	roots := x509.NewCertPool()
	if *caFile != "" {
		pem, err := os.ReadFile(*caFile)
		if err != nil || !roots.AppendCertsFromPEM(pem) {
			log.Fatalf("the certificate authority in %s: %v", *caFile, err)
		}
	}
	tlsConfig := &tls.Config{RootCAs: roots, ServerName: parsed.Hostname(), MinVersion: tls.VersionTLS12}
	dialer := &net.Dialer{Timeout: 5 * time.Second}
	transport := func(keepAlive bool) *http.Transport {
		return &http.Transport{
			DialContext: func(ctx context.Context, network, _ string) (net.Conn, error) {
				return dialer.DialContext(ctx, network, *connect)
			},
			TLSClientConfig: tlsConfig, DisableKeepAlives: !keepAlive, MaxIdleConnsPerHost: 64,
			ForceAttemptHTTP2: false,
		}
	}
	kept := &http.Client{Transport: transport(true), Timeout: 30 * time.Second}
	fresh := &http.Client{Transport: transport(false), Timeout: 30 * time.Second}
	rec := &recorder{reasons: map[string]int{}, failedAt: map[string]int{}, ws: wsSummary{Reasons: map[string]int{}}}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stop()
	var running sync.WaitGroup
	for index := range *sockets {
		running.Go(func() { keepWebSocket(ctx, *target, kept, rec, index) })
	}
	started := time.Now()
	ticker := time.NewTicker(time.Second / time.Duration(*rate))
	var sent int64
	for ctx.Err() == nil {
		select {
		case <-ctx.Done():
		case <-ticker.C:
			sent++
			client, method := kept, http.MethodGet
			switch sent % 10 {
			case 0:
				client = fresh
			case 5:
				client, method = fresh, http.MethodPost
			}
			running.Go(func() { send(client, method, *target, rec) })
		}
	}
	ticker.Stop()
	running.Wait()
	print(rec, time.Since(started))
}

func send(client *http.Client, method, target string, rec *recorder) {
	var body io.Reader
	if method == http.MethodPost {
		body = bytes.NewBufferString(`{"drill":"dr-27"}`)
	}
	started := time.Now()
	request, err := http.NewRequest(method, target, body)
	if err != nil {
		rec.request(started, err.Error())
		return
	}
	response, err := client.Do(request)
	if err != nil {
		rec.request(started, fmt.Sprintf("%s: %v", method, trim(err)))
		return
	}
	_, _ = io.Copy(io.Discard, response.Body)
	_ = response.Body.Close()
	failure := ""
	if response.StatusCode != http.StatusOK {
		failure = fmt.Sprintf("%s: status %d", method, response.StatusCode)
	}
	rec.request(started, failure)
}

// trim keeps an error's message short and free of the addresses and ports that make each one unique.
func trim(err error) string {
	var opErr *net.OpError
	if ok := asOpError(err, &opErr); ok {
		return opErr.Op + ": " + opErr.Err.Error()
	}
	return err.Error()
}

func asOpError(err error, target **net.OpError) bool {
	for err != nil {
		if op, ok := err.(*net.OpError); ok {
			*target = op
			return true
		}
		unwrapped, ok := err.(interface{ Unwrap() error })
		if !ok {
			return false
		}
		err = unwrapped.Unwrap()
	}
	return false
}

// keepWebSocket keeps one WebSocket open until ctx ends, opening a new one whenever the server closes it.
func keepWebSocket(ctx context.Context, target string, client *http.Client, rec *recorder, index int) {
	wsURL := "wss" + target[len("https"):]
	// Spread the opening so the sockets do not all land on the same Replica at once.
	select {
	case <-ctx.Done():
		return
	case <-time.After(time.Duration(index) * 100 * time.Millisecond):
	}
	for ctx.Err() == nil {
		dialCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
		conn, _, err := websocket.Dial(dialCtx, wsURL, &websocket.DialOptions{HTTPClient: client})
		cancel()
		if err != nil {
			if ctx.Err() == nil {
				rec.wsFailed("dial: " + trim(err))
				time.Sleep(time.Second)
			}
			continue
		}
		rec.lock.Lock()
		rec.ws.Opened++
		rec.lock.Unlock()
		closed, ok := echo(ctx, conn, rec)
		if ok {
			rec.lock.Lock()
			rec.ws.Closed = append(rec.ws.Closed, closed)
			rec.lock.Unlock()
		}
	}
}

// echo sends a message every second and reads it back, until the server closes the WebSocket or ctx ends.
func echo(ctx context.Context, conn *websocket.Conn, rec *recorder) (wsClose, bool) {
	record := wsClose{OpenedAt: time.Now()}
	readCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	_, greeting, err := conn.Read(readCtx)
	cancel()
	if err != nil {
		return closedWith(record, err, ctx, conn, rec)
	}
	record.Replica = string(greeting)
	record.LastEchoAt = time.Now()
	for sequence := 0; ; sequence++ {
		select {
		case <-ctx.Done():
			_ = conn.Close(websocket.StatusNormalClosure, "the drill ended")
			return record, false
		case <-time.After(time.Second):
		}
		message := fmt.Appendf(nil, "dr-27 %d", sequence)
		writeCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
		err := conn.Write(writeCtx, websocket.MessageText, message)
		if err == nil {
			var answer []byte
			_, answer, err = conn.Read(writeCtx)
			if err == nil && !bytes.Equal(answer, message) {
				err = fmt.Errorf("echoed %q for %q", answer, message)
			}
		}
		cancel()
		if err != nil {
			return closedWith(record, err, ctx, conn, rec)
		}
		record.LastEchoAt = time.Now()
	}
}

// closedWith records how a WebSocket ended: a close from the server is a drain, anything else a failure.
func closedWith(record wsClose, err error, ctx context.Context, conn *websocket.Conn, rec *recorder) (wsClose, bool) {
	record.ClosedAt = time.Now()
	_ = conn.CloseNow()
	if ctx.Err() != nil {
		return record, false
	}
	// The proxy ends a drained target's WebSockets by closing their connections, which reads as EOF.
	status := websocket.CloseStatus(err)
	if status == -1 && !errors.Is(err, io.EOF) && !errors.Is(err, io.ErrUnexpectedEOF) {
		rec.wsFailed("echo: " + trim(err))
		return record, false
	}
	record.CloseStatus = int(status)
	return record, true
}

func print(rec *recorder, took time.Duration) {
	rec.lock.Lock()
	defer rec.lock.Unlock()
	slices.Sort(rec.latencies)
	at := func(q float64) float64 {
		if len(rec.latencies) == 0 {
			return 0
		}
		return float64(rec.latencies[int(q*float64(len(rec.latencies)-1))].Microseconds()) / 1000
	}
	out := summary{Requests: rec.requests, Failures: rec.failures, Reasons: rec.reasons,
		FailedAt: rec.failedAt, Seconds: took.Seconds(), P50Ms: at(0.5), P99Ms: at(0.99), MaxMs: at(1), WebSockets: rec.ws}
	encoded, _ := json.MarshalIndent(out, "", "  ")
	fmt.Println(string(encoded))
}
