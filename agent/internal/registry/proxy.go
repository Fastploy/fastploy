package registry

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"maps"
	"net/http"
	"net/http/httputil"
	"net/url"
	"strings"
	"sync"
	"time"

	fpruntime "github.com/fastploy/fastploy/agent/internal/runtime"
)

// Prefix is where agent:80 serves the registry to the control plane: `/v1/system/registry/v2/…`
// is Distribution's `/v2/…`, for admin only. The gateway's internal API is the only way to agent:80.
const Prefix = "/v1/system/registry/"

// AdminHeader carries the control plane's credential: the gateway keeps Authorization for itself.
const AdminHeader = "X-Fastploy-Registry-Authorization"

// challenge asks a client without a valid credential to sign in with one.
const challenge = `Basic realm="Fastploy Registry"`

// maxManifestBytes is the largest image manifest the registry takes, which is Distribution's own limit.
const maxManifestBytes = 4 << 20

// manifestTypes are the manifests a tag may name: asked without them, Distribution answers that it has none.
const manifestTypes = "application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json, " +
	"application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.docker.distribution.manifest.v2+json"

// errNotHere answers the control plane while this Server runs no registry, as after the registry moved.
var errNotHere = errors.New("this Server does not run the Compute's registry")

// Proxy checks every request with Decide before Distribution sees it.
type Proxy struct {
	// Key is the key of the registry this Server runs, or an error while it runs none.
	Key func() ([]byte, error)
	// Unavailable is why the registry cannot serve now, such as its storage credential that expired while the control
	// plane was away, or nil.
	Unavailable func() error
	// Upstream reaches Distribution, on its Unix socket.
	Upstream http.RoundTripper
	// Now is the clock build credentials expire by; time.Now when nil.
	Now func() time.Time

	// tags is held while a build makes its tag, so two pushes of one tag never both find it missing.
	tags sync.Mutex
	// mu guards ended: the usernames of the build credentials that ended, each until it would have expired. A build that
	// runs again after its Agent crashed has another, which works.
	mu    sync.Mutex
	ended map[string]time.Time
}

// Pulls serves wg0: every Server's containerd, and builds.
func (p *Proxy) Pulls() http.Handler {
	return http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		if request.Method == http.MethodDelete && request.URL.EscapedPath() == fpruntime.BuildCredentialPath {
			p.endCredential(response, request)
			return
		}
		p.serve(response, request, false, request.Header.Get("Authorization"), request.URL.EscapedPath())
	})
}

// Admin serves agent:80 under Prefix: the control plane, as admin, with its credential in AdminHeader.
func (p *Proxy) Admin() http.Handler {
	return http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		escaped := strings.TrimPrefix(request.URL.EscapedPath(), strings.TrimSuffix(Prefix, "/"))
		p.serve(response, request, true, request.Header.Get(AdminHeader), escaped)
	})
}

func (p *Proxy) serve(response http.ResponseWriter, request *http.Request, admin bool, authorization, escaped string) {
	key, err := p.Key()
	if err != nil {
		status := http.StatusServiceUnavailable
		if admin {
			status = http.StatusNotFound
		}
		writeError(response, status, "UNAVAILABLE", errNotHere.Error()+".")
		return
	}
	role := p.roleOf(key, authorization)
	switch Decide(Request{Admin: admin, Method: request.Method, Path: escaped, Query: request.URL.Query()}, role) {
	case Unauthenticated:
		response.Header().Set("WWW-Authenticate", challenge)
		writeError(response, http.StatusUnauthorized, "UNAUTHORIZED", "Sign in with a credential of this Compute.")
		return
	case Denied:
		writeError(response, http.StatusForbidden, "DENIED", "This credential may not do that.")
		return
	case Allowed:
	}
	if p.Unavailable != nil {
		if err := p.Unavailable(); err != nil {
			writeError(response, http.StatusServiceUnavailable, "UNAVAILABLE", err.Error())
			return
		}
	}
	if role != nil && role.Kind == KindBuild && request.Method == http.MethodPut &&
		escaped == "/v2/"+role.Repository+"/manifests/"+role.Tag {
		p.makeTag(response, request, escaped)
		return
	}
	p.forward(escaped).ServeHTTP(response, request)
}

func (p *Proxy) now() time.Time {
	if p.Now == nil {
		return time.Now()
	}
	return p.Now()
}

// roleOf is RoleOf, but for a build's credential that ended with its build.
func (p *Proxy) roleOf(key []byte, authorization string) *Role {
	role := RoleOf(key, authorization, p.now())
	if role == nil || role.Kind != KindBuild {
		return role
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if _, ended := p.ended[role.Username]; ended {
		return nil
	}
	return role
}

// makeTag pushes a build's image under its tag, once: from then on the tag names that image. The same manifest again,
// as after an answer that got lost, is let through.
func (p *Proxy) makeTag(response http.ResponseWriter, request *http.Request, escaped string) {
	manifest, err := io.ReadAll(http.MaxBytesReader(response, request.Body, maxManifestBytes))
	if err != nil {
		writeError(response, http.StatusRequestEntityTooLarge, "MANIFEST_INVALID",
			fmt.Sprintf("An image's manifest has at most %d MiB.", maxManifestBytes>>20))
		return
	}
	p.tags.Lock()
	defer p.tags.Unlock()
	held, err := p.tagged(request, escaped)
	if err != nil {
		slog.Warn("the registry did not say whether a build's tag exists", "error", err)
		writeError(response, http.StatusServiceUnavailable, "UNAVAILABLE",
			"The Compute's registry is starting or restarting; try again in a moment.")
		return
	}
	sum := sha256.Sum256(manifest)
	if held != "" && held != "sha256:"+hex.EncodeToString(sum[:]) {
		writeError(response, http.StatusForbidden, "DENIED", "This build pushed another image already.")
		return
	}
	request.Body, request.ContentLength = io.NopCloser(bytes.NewReader(manifest)), int64(len(manifest))
	p.forward(escaped).ServeHTTP(response, request)
}

// tagged is the digest Distribution holds under a manifest's path, or "".
func (p *Proxy) tagged(request *http.Request, escaped string) (string, error) {
	head, err := http.NewRequestWithContext(request.Context(), http.MethodHead, "http://registry"+escaped, nil)
	if err != nil {
		return "", err
	}
	head.Header.Set("Accept", manifestTypes)
	answer, err := p.Upstream.RoundTrip(head)
	if err != nil {
		return "", err
	}
	defer answer.Body.Close()
	digest := answer.Header.Get("Docker-Content-Digest")
	switch {
	case answer.StatusCode == http.StatusNotFound:
		return "", nil
	case answer.StatusCode == http.StatusOK && digest != "":
		return digest, nil
	}
	return "", fmt.Errorf("the registry answered %d", answer.StatusCode)
}

// endCredential ends a build's credential before it expires, which the Agent that ran the build asks for once the build
// ended. Only this Agent's memory holds it: after a restart, the credential ends when it expires.
func (p *Proxy) endCredential(response http.ResponseWriter, request *http.Request) {
	key, err := p.Key()
	if err != nil {
		writeError(response, http.StatusServiceUnavailable, "UNAVAILABLE", errNotHere.Error()+".")
		return
	}
	role := RoleOf(key, request.Header.Get("Authorization"), p.now())
	if role == nil || role.Kind != KindBuild {
		writeError(response, http.StatusUnauthorized, "UNAUTHORIZED", "Sign in with a build's credential.")
		return
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.ended == nil {
		p.ended = map[string]time.Time{}
	}
	maps.DeleteFunc(p.ended, func(_ string, expires time.Time) bool { return expires.Before(p.now()) })
	p.ended[role.Username] = role.Expires
	response.WriteHeader(http.StatusNoContent)
}

// forward sends the request as checked to Distribution, without its credentials, streaming both ways: layers are
// large, and a push sends them in chunks.
func (p *Proxy) forward(escaped string) http.Handler {
	return &httputil.ReverseProxy{
		Rewrite: func(out *httputil.ProxyRequest) {
			out.Out.URL = &url.URL{Scheme: "http", Host: "registry", Path: escaped, RawQuery: out.In.URL.RawQuery}
			out.Out.Host = out.In.Host
			out.Out.Header.Del("Authorization")
			out.Out.Header.Del(AdminHeader)
		},
		Transport:     p.Upstream,
		FlushInterval: -1,
		ErrorHandler: func(response http.ResponseWriter, _ *http.Request, err error) {
			slog.Warn("the registry did not answer", "error", err)
			writeError(response, http.StatusServiceUnavailable, "UNAVAILABLE",
				"The Compute's registry is starting or restarting; try again in a moment.")
		},
	}
}

// writeError answers as Distribution does, so a client shows the message.
func writeError(response http.ResponseWriter, status int, code, message string) {
	response.Header().Set("Content-Type", "application/json")
	response.Header().Set("Docker-Distribution-Api-Version", "registry/2.0")
	response.WriteHeader(status)
	body := map[string][]map[string]string{"errors": {{"code": code, "message": message}}}
	_ = json.NewEncoder(response).Encode(body)
}
