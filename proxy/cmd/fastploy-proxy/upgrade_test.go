package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/tls"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	goruntime "runtime"
	"strconv"
	"syscall"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/fastploy/fastploy/proxy/internal/config"
	"github.com/fastploy/fastploy/proxy/internal/loadtest"
	"github.com/fastploy/fastploy/proxy/internal/testcert"
)

// TestLoadBinaryUpgrade runs the built binary, sends it 200 requests per second with a WebSocket open, and upgrades
// it in place with SIGHUP: no request fails, the WebSocket stays open on the old process through the drain window,
// and the new process serves everything after.
func TestLoadBinaryUpgrade(t *testing.T) {
	if testing.Short() {
		t.Skip("load test")
	}

	dir := t.TempDir()
	binary := filepath.Join(dir, "fastploy-proxy")
	build := exec.Command("go", "build", "-o", binary, ".")
	build.Stderr = os.Stderr
	require.NoError(t, build.Run())

	socketDir, err := os.MkdirTemp("", "fp")
	require.NoError(t, err)
	t.Cleanup(func() { os.RemoveAll(socketDir) })
	control := filepath.Join(socketDir, "c.sock")
	httpsAddr := "127.0.0.1:" + strconv.Itoa(freePort(t))
	logs, err := os.Create(filepath.Join(dir, "proxy.log"))
	require.NoError(t, err)

	proxy := exec.Command(binary,
		"-http", "127.0.0.1:"+strconv.Itoa(freePort(t)),
		"-https", httpsAddr,
		"-metrics", "",
		"-control", control,
		"-state", filepath.Join(dir, "proxy.json"),
	)
	proxy.Stdout, proxy.Stderr = logs, logs
	require.NoError(t, proxy.Start())
	exited := make(chan struct{})
	go func() {
		_ = proxy.Wait()
		close(exited)
	}()
	t.Cleanup(func() {
		_ = proxy.Process.Kill()
		if t.Failed() {
			data, _ := os.ReadFile(logs.Name())
			t.Logf("proxy logs:\n%s", data)
		}
	})

	client := controlClient(control)
	require.Eventually(t, func() bool { _, err := status(client); return err == nil }, 10*time.Second, 20*time.Millisecond)

	app := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		time.Sleep(5 * time.Millisecond)
		fmt.Fprint(w, "app")
	}))
	t.Cleanup(app.Close)
	sockets := httptest.NewServer(http.HandlerFunc(echoWebSocket))
	t.Cleanup(sockets.Close)

	certFile, keyFile := testcert.Write(t, dir, "c1", "*.example.com")
	drain := 3 * time.Second
	doc := config.Document{
		Revision:     "r1",
		Certificates: []config.Certificate{{ID: "c1", CertFile: certFile, KeyFile: keyFile}},
		DrainTimeout: config.Duration(drain),
		Routes: []config.Route{
			{ID: "app", AppID: "app", Host: "app.example.com", Targets: []config.Target{{Address: app.Listener.Addr().String()}}},
			{ID: "ws", AppID: "ws", Host: "ws.example.com", Targets: []config.Target{{Address: sockets.Listener.Addr().String()}}},
		},
	}
	apply(t, client, doc)
	before, err := status(client)
	require.NoError(t, err)
	assert.Equal(t, proxy.Process.Pid, before.PID)

	dial := func(ctx context.Context) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "tcp", httpsAddr)
	}
	load := loadtest.Start(t, 200, "https://app.example.com/", dial)
	socket := dialWebSocket(t, dial)
	time.Sleep(time.Second)

	require.NoError(t, proxy.Process.Signal(syscall.SIGHUP))
	upgradedAt := time.Now()
	var after statusBody
	require.Eventually(t, func() bool {
		after, err = status(client)
		return err == nil && after.PID != before.PID
	}, 30*time.Second, 10*time.Millisecond, "the new process never answered on the control socket")
	t.Logf("new process %d answered %s after SIGHUP", after.PID, time.Since(upgradedAt).Round(time.Millisecond))
	assert.Equal(t, "r1", after.Revision, "the new process serves the saved document")
	if goruntime.GOOS == "linux" {
		// The Agent knows the new binary took over by its SHA-256.
		built, err := os.ReadFile(binary)
		require.NoError(t, err)
		sum := sha256.Sum256(built)
		assert.Equal(t, hex.EncodeToString(sum[:]), after.BinarySHA256)
	}
	t.Cleanup(func() { _ = syscall.Kill(after.PID, syscall.SIGKILL) })

	// The old process keeps the WebSocket while it drains.
	time.Sleep(500 * time.Millisecond)
	assertEcho(t, socket, "kept through the upgrade")

	select {
	case <-exited:
		t.Fatal("the old process exited before its drain window ended")
	default:
	}
	select {
	case <-exited:
		t.Logf("old process exited %s after SIGHUP", time.Since(upgradedAt).Round(time.Millisecond))
	case <-time.After(drain + 5*time.Second):
		_ = proxy.Process.Signal(syscall.SIGQUIT)
		time.Sleep(time.Second)
		t.Fatal("the old process never exited")
	}
	_, _, err = socket.Read(t.Context())
	assert.Error(t, err, "the WebSocket closes at the end of the drain window")

	// A new WebSocket and the load reach the new process.
	assertEcho(t, dialWebSocket(t, dial), "new process")
	time.Sleep(500 * time.Millisecond)
	load.Finish(t)

	require.NoError(t, syscall.Kill(after.PID, syscall.SIGTERM))
}

type statusBody struct {
	PID          int    `json:"pid"`
	BinarySHA256 string `json:"binarySHA256"`
	Revision     string `json:"revision"`
}

func controlClient(socket string) *http.Client {
	return &http.Client{
		Timeout: 30 * time.Second,
		Transport: &http.Transport{
			DisableKeepAlives: true,
			DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
				return (&net.Dialer{}).DialContext(ctx, "unix", socket)
			},
		},
	}
}

func status(client *http.Client) (statusBody, error) {
	var body statusBody
	resp, err := client.Get("http://proxy/status")
	if err != nil {
		return body, err
	}
	defer resp.Body.Close()
	err = json.NewDecoder(resp.Body).Decode(&body)
	return body, err
}

func apply(t *testing.T, client *http.Client, doc config.Document) {
	t.Helper()
	data, err := json.Marshal(doc)
	require.NoError(t, err)
	req, err := http.NewRequest(http.MethodPut, "http://proxy/config", bytes.NewReader(data))
	require.NoError(t, err)
	resp, err := client.Do(req)
	require.NoError(t, err)
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(body))
}

func dialWebSocket(t *testing.T, dial func(ctx context.Context) (net.Conn, error)) *websocket.Conn {
	t.Helper()
	httpClient := &http.Client{Transport: &http.Transport{
		TLSClientConfig: &tls.Config{InsecureSkipVerify: true},
		DialContext:     func(ctx context.Context, _, _ string) (net.Conn, error) { return dial(ctx) },
	}}
	conn, _, err := websocket.Dial(t.Context(), "wss://ws.example.com/", &websocket.DialOptions{HTTPClient: httpClient})
	require.NoError(t, err)
	t.Cleanup(func() { _ = conn.CloseNow() })
	return conn
}

func assertEcho(t *testing.T, conn *websocket.Conn, message string) {
	t.Helper()
	require.NoError(t, conn.Write(t.Context(), websocket.MessageText, []byte(message)))
	_, body, err := conn.Read(t.Context())
	require.NoError(t, err)
	assert.Equal(t, message, string(body))
}

func echoWebSocket(w http.ResponseWriter, r *http.Request) {
	c, err := websocket.Accept(w, r, &websocket.AcceptOptions{})
	if err != nil {
		return
	}
	defer c.CloseNow()
	for {
		kind, body, err := c.Read(r.Context())
		if err != nil {
			return
		}
		if c.Write(r.Context(), kind, body) != nil {
			return
		}
	}
}

func freePort(t *testing.T) int {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err)
	defer listener.Close()
	return listener.Addr().(*net.TCPAddr).Port
}
