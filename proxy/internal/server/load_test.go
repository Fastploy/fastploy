package server

import (
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/fastploy/fastploy/proxy/internal/config"
	"github.com/fastploy/fastploy/proxy/internal/loadtest"
)

// replica is an App Replica that stops the way a container does: it finishes its requests, then closes.
type replica struct {
	server  *httptest.Server
	address string
}

func startReplica(t testing.TB, name string) *replica {
	t.Helper()

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		time.Sleep(5 * time.Millisecond)
		fmt.Fprint(w, name)
	}))
	t.Cleanup(server.Close)
	return &replica{server: server, address: server.Listener.Addr().String()}
}

func (r *replica) stop() {
	r.server.Config.SetKeepAlivesEnabled(false)
	r.server.Close()
}

// TestLoadTargetSwitch is a rollout under 200 requests per second: a new Replica joins, the old one
// leaves the document, and after a short wait (5 s in production) it stops. Ten deploys in a row give no failed
// request.
func TestLoadTargetSwitch(t *testing.T) {
	if testing.Short() {
		t.Skip("load test")
	}

	p := startTestProxy(t)
	certificates := []config.Certificate{p.cert("c1", "app.example.com")}
	apply := func(revision int, replicas ...*replica) {
		addresses := make([]string, 0, len(replicas))
		for _, r := range replicas {
			addresses = append(addresses, r.address)
		}
		doc := document(fmt.Sprintf("r%d", revision), route("web", "app.example.com", addresses...))
		doc.Certificates = certificates
		doc.DrainTimeout = config.Duration(5 * time.Second)
		p.mustApply(doc)
	}

	current := startReplica(t, "v0")
	apply(0, current)

	l := loadtest.Start(t, 200, "https://app.example.com/", func(ctx context.Context) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "tcp", p.httpsAddr)
	})
	time.Sleep(300 * time.Millisecond)

	for deploy := 1; deploy <= 10; deploy++ {
		next := startReplica(t, fmt.Sprintf("v%d", deploy))
		apply(deploy*2-1, current, next)
		time.Sleep(150 * time.Millisecond)
		apply(deploy*2, next)
		time.Sleep(150 * time.Millisecond)
		current.stop()
		current = next
	}
	time.Sleep(300 * time.Millisecond)
	l.Finish(t)

	_, body := p.get("https://app.example.com/")
	assert.Equal(t, "v10", body)
}

// TestLoadReplicaStoppingBeforeItLeavesTheDocument is the bounded acknowledgement of a new document: an entrance that
// has not applied the new document yet still routes to a Replica that stopped. GETs are retried on another target and
// the stopped one leaves the pool at once.
func TestLoadReplicaStoppingBeforeItLeavesTheDocument(t *testing.T) {
	if testing.Short() {
		t.Skip("load test")
	}

	p := startTestProxy(t)
	one, two := startReplica(t, "one"), startReplica(t, "two")
	doc := document("r1", route("web", "app.example.com", one.address, two.address))
	doc.Certificates = []config.Certificate{p.cert("c1", "app.example.com")}
	p.mustApply(doc)

	var sent, failed int
	for i := range 200 {
		if i == 50 {
			one.stop()
		}
		resp, _ := p.get("https://app.example.com/")
		sent++
		if resp.StatusCode != http.StatusOK {
			failed++
		}
	}
	t.Logf("load: %d GETs while a Replica stopped, %d failures", sent, failed)
	assert.Zero(t, failed)
	require.Eventually(t, func() bool {
		return p.status().Routes[0].Targets[0].State == "unhealthy"
	}, 2*time.Second, 20*time.Millisecond)
}
