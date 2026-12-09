//go:build integration

package runtime

import (
	"compress/gzip"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

func TestAForwardReachesAPortInsideTheContainer(t *testing.T) {
	r := realReconciler(t, Store{Directory: t.TempDir()})
	runReconciler(t, r)
	replica := shellReplica("it-forward", "mkdir -p /tmp/w && echo ok > /tmp/w/index.html && exec httpd -f -p 8080 -h /tmp/w")
	replica.Spec.Startup = &v1.Probe{HTTP: &v1.HTTPProbe{Port: 8080, Path: "/"}, PeriodSeconds: 1, TimeoutSeconds: 1,
		FailureThreshold: 30, SuccessThreshold: 1}
	apply(t, r, "1", replica)
	within(t, time.Minute, "httpd answers", func() bool { return phaseOf(r, "it-forward") == v1.PhaseRunning })
	server := httptest.NewServer(&Streams{Reconciler: r})
	t.Cleanup(server.Close)
	conn, _, err := websocket.DefaultDialer.Dial(wsURL(server, "containers/it-forward/forward?environment=prod&port=8080"), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	if err := conn.WriteMessage(websocket.BinaryMessage, []byte("GET / HTTP/1.0\r\n\r\n")); err != nil {
		t.Fatal(err)
	}
	var answer strings.Builder
	_ = conn.SetReadDeadline(time.Now().Add(10 * time.Second))
	for {
		_, data, err := conn.ReadMessage()
		if err != nil {
			if !websocket.IsCloseError(err, websocket.CloseNormalClosure) {
				t.Fatalf("%v after %q", err, answer.String())
			}
			break
		}
		answer.Write(data)
	}
	if !strings.HasPrefix(answer.String(), "HTTP/1.1 200 OK\r\n") || !strings.HasSuffix(answer.String(), "\r\n\r\nok\n") {
		t.Fatalf("%q", answer.String())
	}
	apply(t, r, "2")
}

func TestAnArchiveHoldsWhatTheContainerWrote(t *testing.T) {
	r := realReconciler(t, Store{Directory: t.TempDir()})
	runReconciler(t, r)
	apply(t, r, "1", shellReplica("it-archive", "mkdir -p /tmp/a/sub && echo hello > /tmp/a/sub/f && "+
		"chmod 600 /tmp/a/sub/f && ln -s /etc/passwd /tmp/a/l && touch /tmp/a/done && exec sleep 3600"))
	within(t, time.Minute, "it runs", func() bool { return phaseOf(r, "it-archive") == v1.PhaseRunning })
	server := httptest.NewServer(&Streams{Reconciler: r})
	t.Cleanup(server.Close)
	var entries []tarEntry
	within(t, 30*time.Second, "the files are there", func() bool {
		entries = archiveFrom(t, server.URL+Prefix+"containers/it-archive/archive?environment=prod&path=/tmp/a")
		return len(entries) == 5
	})
	if fmt.Sprint(entries) != "[5 a/  0 a/done  2 a/l /etc/passwd 5 a/sub/  0 a/sub/f ]" ||
		entries[4].content != "hello\n" || entries[4].mode != 0o600 || entries[4].uid != 0 {
		t.Fatalf("%v %+v", entries, entries[4])
	}
	passwd := archiveFrom(t, server.URL+Prefix+"containers/it-archive/archive?environment=prod&path=/etc/passwd")
	if len(passwd) != 1 || !strings.HasPrefix(passwd[0].content, "root:x:0:0:") {
		t.Fatalf("the container's /etc/passwd: %+v", passwd)
	}
	apply(t, r, "2")
}

// archiveFrom reads an archive stream; nil when it does not answer 200.
func archiveFrom(t *testing.T, url string) []tarEntry {
	t.Helper()
	response, err := http.Get(url)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return nil
	}
	unzipped, err := gzip.NewReader(response.Body)
	if err != nil {
		t.Fatal(err)
	}
	return untar(t, unzipped)
}
