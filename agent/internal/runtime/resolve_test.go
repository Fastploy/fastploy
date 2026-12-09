package runtime

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

const resolvedDigest = "sha256:5891b5b522d5df086d0ff0b110fbd9d21bb4fc7163af34d08286a2e846f6be03"

// loopbackRegistry is a registry only this Server reaches, on the loopback (the resolver speaks plain HTTP there only):
// team/api:1.4 is an index behind Basic auth as octo with s3cret.
func loopbackRegistry(t *testing.T) string {
	t.Helper()
	server := httptest.NewServer(http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		if user, password, ok := request.BasicAuth(); !ok || user != "octo" || password != "s3cret" {
			response.Header().Set("WWW-Authenticate", `Basic realm="private"`)
			response.WriteHeader(http.StatusUnauthorized)
			return
		}
		if request.URL.Path != "/v2/team/api/manifests/1.4" {
			response.WriteHeader(http.StatusNotFound)
			return
		}
		response.Header().Set("Content-Type", "application/vnd.oci.image.index.v1+json")
		response.Header().Set("Docker-Content-Digest", resolvedDigest)
		response.Header().Set("Content-Length", "312")
	}))
	t.Cleanup(server.Close)
	return strings.TrimPrefix(server.URL, "http://")
}

func TestResolveReadsTheDigestFromARegistryOnlyThisServerReaches(t *testing.T) {
	host := loopbackRegistry(t)
	credential := &v1.RegistryCredential{Host: host, Username: "octo", Password: "s3cret"}
	c := &Containerd{}

	digest, err := c.Resolve(context.Background(), host+"/team/api:1.4", credential)
	if err != nil || digest != resolvedDigest {
		t.Fatalf("%q %v", digest, err)
	}
	wrong := &v1.RegistryCredential{Host: host, Username: "octo", Password: "wrong"}
	closed, _ := net.Listen("tcp", "127.0.0.1:0")
	gone := closed.Addr().String()
	_ = closed.Close()
	for name, ask := range map[string]struct {
		image      string
		credential *v1.RegistryCredential
		problem    v1.ImageProblem
	}{
		"a missing tag":          {host + "/team/api:9.9", credential, v1.ImageNotFound},
		"a wrong password":       {host + "/team/api:1.4", wrong, v1.ImageUnauthorized},
		"no credential":          {host + "/team/api:1.4", nil, v1.ImageUnauthorized},
		"a registry that's gone": {gone + "/team/api:1.4", nil, v1.ImageUnreachable},
	} {
		_, err := c.Resolve(context.Background(), ask.image, ask.credential)
		if err == nil || imageProblem(err) != ask.problem {
			t.Errorf("%s: %v reads as %q", name, err, imageProblemOrNone(err))
		}
	}
}

func imageProblemOrNone(err error) v1.ImageProblem {
	if err == nil {
		return ""
	}
	return imageProblem(err)
}

// fakeResolver answers digest, or err, and records what it was asked.
type fakeResolver struct {
	digest     string
	err        error
	image      string
	credential *v1.RegistryCredential
}

func (f *fakeResolver) Resolve(_ context.Context, image string, credential *v1.RegistryCredential) (string, error) {
	f.image, f.credential = image, credential
	return f.digest, f.err
}

// resolveServer serves the streams with images, its sealed credentials "opened" by stripping a "sealed:" prefix.
func resolveServer(t *testing.T, images ImageResolver) string {
	t.Helper()
	open := func(sealed []byte) ([]byte, error) {
		opened, ok := strings.CutPrefix(string(sealed), "sealed:")
		if !ok {
			return nil, errors.New("not sealed to this Server")
		}
		return []byte(opened), nil
	}
	server := httptest.NewServer(&Streams{Images: images, Open: open})
	t.Cleanup(server.Close)
	return server.URL + Prefix + resolvePath
}

func post(t *testing.T, url, body string) (int, string) {
	t.Helper()
	response, err := http.Post(url, "application/json", strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	answer, _ := io.ReadAll(response.Body)
	return response.StatusCode, string(answer)
}

func TestTheResolveStreamOpensTheSealedCredentialAndAnswersTheDigest(t *testing.T) {
	images := &fakeResolver{digest: resolvedDigest}
	url := resolveServer(t, images)
	// "sealed:{…}" in base64, as the control plane seals the credential to the Server.
	sealed := "c2VhbGVkOnsiaG9zdCI6InJlZ2lzdHJ5LmxhbiIsInVzZXJuYW1lIjoib2N0byIsInBhc3N3b3JkIjoiczNjcmV0In0="

	code, body := post(t, url, `{"image":"registry.lan/team/api:1.4","registry":"`+sealed+`"}`)
	if code != http.StatusOK || body != `{"digest":"`+resolvedDigest+`","problem":null,"error":null}` {
		t.Fatalf("%d %s", code, body)
	}
	want := v1.RegistryCredential{Host: "registry.lan", Username: "octo", Password: "s3cret"}
	if images.image != "registry.lan/team/api:1.4" || images.credential == nil || *images.credential != want {
		t.Fatalf("asked %q with %+v", images.image, images.credential)
	}

	images.err = errors.New("dial tcp 10.0.0.5:443: i/o timeout")
	code, body = post(t, url, `{"image":"registry.lan/team/api:1.4","registry":null}`)
	if code != http.StatusOK ||
		body != `{"digest":null,"problem":"unreachable","error":"dial tcp 10.0.0.5:443: i/o timeout"}` ||
		images.credential != nil {
		t.Fatalf("%d %s %+v", code, body, images.credential)
	}
}

func TestTheResolveStreamRefusesWhatItMustNotResolve(t *testing.T) {
	url := resolveServer(t, &fakeResolver{digest: resolvedDigest})
	for name, ask := range map[string]struct {
		body string
		code int
	}{
		"the Compute's own registry":    {`{"image":"registry.fastploy.internal/app-1:build-1","registry":null}`, http.StatusForbidden},
		"a credential sealed elsewhere": {`{"image":"registry.lan/team/api:1.4","registry":"eyJob3N0IjoiIn0="}`, http.StatusBadRequest},
		"an unknown field":              {`{"image":"registry.lan/team/api:1.4","registry":null,"pull":true}`, http.StatusBadRequest},
	} {
		if code, body := post(t, url, ask.body); code != ask.code {
			t.Errorf("%s: %d %s", name, code, body)
		}
	}
	if code, _ := get(t, url); code != http.StatusMethodNotAllowed {
		t.Errorf("GET: %d", code)
	}
	unserved := httptest.NewServer(&Streams{})
	t.Cleanup(unserved.Close)
	if code, _ := post(t, unserved.URL+Prefix+resolvePath, `{"image":"registry.lan/team/api:1.4","registry":null}`); code != http.StatusNotFound {
		t.Errorf("a Server without the runtime: %d", code)
	}
}
