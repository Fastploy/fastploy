package identity

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

func fixtureAnswer(t *testing.T) v1.EnrollAnswer {
	t.Helper()
	data, err := os.ReadFile("../../protocol/v1/testdata/enroll.answer.json")
	if err != nil {
		t.Fatal(err)
	}
	var answer v1.EnrollAnswer
	if err := v1.Decode(data, &answer); err != nil {
		t.Fatal(err)
	}
	return answer
}

func testClient(t *testing.T, url string) *Client {
	t.Helper()
	client, err := NewClient(url, "")
	if err != nil {
		t.Fatal(err)
	}
	return client
}

func TestEnrollSendsAVerifiableRequestAndReadsTheAnswer(t *testing.T) {
	id, _ := Generate()
	answer, err := os.ReadFile("../../protocol/v1/testdata/enroll.answer.json")
	if err != nil {
		t.Fatal(err)
	}
	var sent v1.EnrollRequest
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		if r.Method != http.MethodPost || r.URL.Path != "/api/agent/v1/enroll" || r.Header.Get("Content-Type") != "application/json" {
			t.Errorf("sent %s %s as %q", r.Method, r.URL.Path, r.Header.Get("Content-Type"))
		}
		if err := v1.Decode(body, &sent); err != nil {
			t.Error(err)
		}
		_, _ = w.Write(answer)
	}))
	defer server.Close()

	got, err := testClient(t, server.URL+"/api/agent/").Enroll(context.Background(), id, "FP-7K2M-Q9XA-4HPW-RT6N", fixtureFacts(t))
	if err != nil {
		t.Fatal(err)
	}
	if got.Name != "home-vm-2" {
		t.Fatalf("answer %+v", got)
	}
	if sent.IdentityKey != id.IdentityKey() || sent.SealingKey != id.SealingKey() || sent.SetupCode != "FP-7K2M-Q9XA-4HPW-RT6N" {
		t.Fatalf("sent %+v", sent)
	}
	if err := Verify(sent.IdentityKey, EnrollmentMessage(sent.SetupCode, sent.IdentityKey, sent.SealingKey), sent.Proof); err != nil {
		t.Fatal(err)
	}
	if err := VerifySealingKey(sent.IdentityKey, sent.SealingKey, sent.SealingKeySignature); err != nil {
		t.Fatal(err)
	}
}

func TestEnrollRefusesAnAnswerWithoutAServerOrCompute(t *testing.T) {
	for name, spoil := range map[string]func(*v1.EnrollAnswer){
		"no Server":  func(a *v1.EnrollAnswer) { a.ServerID = "" },
		"no Compute": func(a *v1.EnrollAnswer) { a.ComputeID = "" },
	} {
		t.Run(name, func(t *testing.T) {
			answer := fixtureAnswer(t)
			if err := CheckEnrollAnswer(answer); err != nil {
				t.Fatalf("the fixture's answer: %v", err)
			}
			spoil(&answer)
			if err := CheckEnrollAnswer(answer); err == nil {
				t.Fatal("accepted the answer")
			}
		})
	}
}

func TestEnrollReportsARefusalWithItsReason(t *testing.T) {
	id, _ := Generate()
	for name, answer := range map[string]struct {
		status int
		body   string
		reason string
	}{
		"a reason":         {http.StatusForbidden, `{"error":"The setup code is invalid, expired or already used."}`, "The setup code is invalid, expired or already used."},
		"no reason":        {http.StatusBadGateway, `<html>Bad gateway</html>`, "Bad Gateway"},
		"a redirect":       {http.StatusFound, ``, "Found"},
		"an unknown field": {http.StatusForbidden, `{"error":"x","debug":"y"}`, "Forbidden"},
	} {
		t.Run(name, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if answer.status == http.StatusFound {
					w.Header().Set("Location", "https://elsewhere.test/v1/enroll")
				}
				w.WriteHeader(answer.status)
				_, _ = io.WriteString(w, answer.body)
			}))
			defer server.Close()
			_, err := testClient(t, server.URL).Enroll(context.Background(), id, "FP-7K2M-Q9XA-4HPW-RT6N", fixtureFacts(t))
			var refused *RefusedError
			if !errors.As(err, &refused) || refused.Status != answer.status || refused.Reason != answer.reason {
				t.Fatalf("got %v", err)
			}
			if strings.Contains(err.Error(), "FP-7K2M") {
				t.Fatal("the error names the setup code")
			}
		})
	}
}

func TestEnrollRefusesAnAnswerProtocolOneDoesNotSay(t *testing.T) {
	id, _ := Generate()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, `{"serverId":"s","computeId":"c","name":"n","meshAddress":null,`+
			`"bundleVersion":null,"token":"k10"}`)
	}))
	defer server.Close()
	if _, err := testClient(t, server.URL).Enroll(context.Background(), id, "FP-7K2M-Q9XA-4HPW-RT6N", fixtureFacts(t)); err == nil {
		t.Fatal("accepted an answer with an unknown field")
	}
}

func TestSignedPostSignsForTheConfiguredHost(t *testing.T) {
	id, _ := Generate()
	var header, target string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		header, target = r.Header.Get("Authorization"), r.URL.RequestURI()
		_, _ = io.WriteString(w, `{}`)
	}))
	defer server.Close()
	client, err := NewClient(server.URL+"/api/agent", "Agents.Fastploy.Test")
	if err != nil {
		t.Fatal(err)
	}
	body := []byte(`{}`)
	if _, err := client.SignedPost(context.Background(), id, "4b7c2a10-8d3e-4f6a-9b21-5c0d7e8f9a12", "/v1/cluster-init", body); err != nil {
		t.Fatal(err)
	}
	parsed, err := ParseAuthorization(header)
	if err != nil || target != "/api/agent/v1/cluster-init" {
		t.Fatalf("sent %q to %q: %v", header, target, err)
	}
	message, _ := RequestMessage(SignedRequest{Host: "agents.fastploy.test", ServerID: parsed.ServerID, Method: http.MethodPost,
		Target: "/v1/cluster-init", Body: body}, parsed.Timestamp, parsed.Nonce)
	if err := Verify(id.IdentityKey(), message, parsed.Signature); err != nil {
		t.Fatal(err)
	}
	if _, err := client.SignedPost(context.Background(), id, parsed.ServerID, "/v1/x/../cluster-init", body); err == nil {
		t.Fatal("signed a target a parser would rewrite")
	}
}

// A signed GET signs the empty body and its target, and an answer longer than asked for is an error, never cut short.
func TestSignedGetSignsTheTargetAndBoundsTheAnswer(t *testing.T) {
	id, _ := Generate()
	var method, header, target, contentType string
	answer := `{"work":[]}`
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		method, header, target, contentType = r.Method, r.Header.Get("Authorization"), r.URL.RequestURI(), r.Header.Get("Content-Type")
		_, _ = io.WriteString(w, answer)
	}))
	defer server.Close()
	client, err := NewClient(server.URL+"/api/agent", "agents.fastploy.test")
	if err != nil {
		t.Fatal(err)
	}
	const serverID = "4b7c2a10-8d3e-4f6a-9b21-5c0d7e8f9a12"
	got, err := client.SignedGet(context.Background(), id, serverID, "/v1/work", 64)
	if err != nil || string(got) != answer || method != http.MethodGet || target != "/api/agent/v1/work" || contentType != "" {
		t.Fatalf("got %s %v; sent %s %s %q", got, err, method, target, contentType)
	}
	parsed, _ := ParseAuthorization(header)
	message, _ := RequestMessage(SignedRequest{Host: "agents.fastploy.test", ServerID: serverID, Method: http.MethodGet,
		Target: "/v1/work"}, parsed.Timestamp, parsed.Nonce)
	if err := Verify(id.IdentityKey(), message, parsed.Signature); err != nil {
		t.Fatal(err)
	}
	if _, err := client.SignedGet(context.Background(), id, serverID, "/v1/work", 5); err == nil ||
		!strings.Contains(err.Error(), "larger than 5 bytes") {
		t.Fatalf("an answer over the limit: %v", err)
	}
	if got, err := client.SignedDownload(context.Background(), id, serverID, "/v1/artifacts/x", 64); err != nil ||
		string(got) != answer || target != "/api/agent/v1/artifacts/x" {
		t.Fatalf("download %s %v", got, err)
	}
}

// Over HTTP/2 every request to a host shares one connection, so a heartbeat's answer would wait behind a large
// artifact's on a slow link.
func TestADownloadHasAConnectionOfItsOwn(t *testing.T) {
	id, _ := Generate()
	connections := map[string]string{}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		connections[r.URL.Path] = r.RemoteAddr
		_, _ = io.WriteString(w, "{}")
	}))
	defer server.Close()
	client, err := NewClient(server.URL, "")
	if err != nil {
		t.Fatal(err)
	}
	const serverID = "4b7c2a10-8d3e-4f6a-9b21-5c0d7e8f9a12"
	for _, target := range []string{"/v1/reports/runtime", "/v1/reports/storage"} {
		if _, err := client.SignedPost(context.Background(), id, serverID, target, []byte("{}")); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := client.SignedDownload(context.Background(), id, serverID, "/v1/releases/bundle", 64); err != nil {
		t.Fatal(err)
	}
	if connections["/v1/reports/runtime"] != connections["/v1/reports/storage"] {
		t.Fatalf("the reports did not share a connection: %v", connections)
	}
	if connections["/v1/releases/bundle"] == connections["/v1/reports/runtime"] {
		t.Fatalf("the download shared the reports' connection: %v", connections)
	}
}

func TestLoadServerRefusesAnIncompleteRecord(t *testing.T) {
	directory := t.TempDir()
	if _, err := LoadServer(directory); !errors.Is(err, ErrNoIdentity) {
		t.Fatalf("got %v", err)
	}
	if err := SaveServer(directory, Server{}); err != nil {
		t.Fatal(err)
	}
	if _, err := LoadServer(directory); err == nil {
		t.Fatal("loaded a record without a serverId")
	}
	if err := SaveServer(directory, Server{ServerID: "other"}); err == nil {
		t.Fatal("replaced server.json")
	}
}

func TestReachesTheControlPlaneOnlyOverHTTPSAndNeverThroughAProxy(t *testing.T) {
	for _, url := range []string{"http://agents.fastploy.app", "ftp://agents.fastploy.app", "agents.fastploy.app"} {
		if _, err := NewClient(url, ""); err == nil || !strings.Contains(err.Error(), "https") {
			t.Errorf("%s: got %v", url, err)
		}
	}
	// Every request, not only the agents URL: a redirect target or a later URL is held to the same rule.
	if _, err := newHTTPClient(requestDeadline).Get("http://agents.fastploy.app/v1/releases"); err == nil || !strings.Contains(err.Error(), "https") {
		t.Fatalf("got %v", err)
	}
	t.Setenv("HTTPS_PROXY", "http://127.0.0.1:1")
	t.Setenv("HTTP_PROXY", "http://127.0.0.1:1")
	if newHTTPClient(requestDeadline).Transport.(httpsOnly).next.(*http.Transport).Proxy != nil {
		t.Fatal("the Agent's client reads the proxy environment")
	}
}
