package gateway

import (
	"bufio"
	"context"
	"io"
	"net"
	"net/http"
	"strings"
	"testing"
	"testing/synctest"
	"time"
)

// A Server's registry answers a layer once its storage holds the last part, which a slow link takes minutes to send.
func TestTheGatewayWaitsForARegistryThatStoresALayer(t *testing.T) {
	for path, waits := range map[string]bool{
		"/v1/system/registry/v2/app/blobs/uploads/1": true,
		"/v1/status": false,
	} {
		t.Run(path, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				transport := newSessionTransport(func(context.Context) (net.Conn, error) {
					gateway, agent := net.Pipe()
					go answerAfter(agent, 4*time.Minute)
					return gateway, nil
				})
				defer transport.CloseIdleConnections()
				request, err := http.NewRequest(http.MethodPatch, "http://"+agentAddress+path, strings.NewReader("layer"))
				if err != nil {
					t.Fatal(err)
				}
				response, err := transport.RoundTrip(request)
				if err == nil {
					_ = response.Body.Close()
				}
				// Past the registry's answer, so its goroutine ends in both cases.
				<-time.After(5 * time.Minute)
				if (err == nil) != waits {
					t.Fatalf("%s: waited for the answer: %v, want %v (%v)", path, err == nil, waits, err)
				}
			})
		})
	}
}

// answerAfter reads one request whole and answers it after wait.
func answerAfter(conn net.Conn, wait time.Duration) {
	defer func() { _ = conn.Close() }()
	request, err := http.ReadRequest(bufio.NewReader(conn))
	if err != nil {
		return
	}
	if _, err := io.Copy(io.Discard, request.Body); err != nil {
		return
	}
	<-time.After(wait)
	_, _ = io.WriteString(conn, "HTTP/1.1 202 Accepted\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
}
