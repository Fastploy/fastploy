package registry

import (
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httputil"
	"net/url"
	"strings"
	"time"
)

// Prefix is where agent:80 serves the registry to the control plane: `/v1/system/registry/v2/…`
// is Distribution's `/v2/…`, for admin only. The gateway's internal API is the only way to agent:80.
const Prefix = "/v1/system/registry/"

// AdminHeader carries the control plane's credential: the gateway keeps Authorization for itself.
const AdminHeader = "X-Fastploy-Registry-Authorization"

// challenge asks a client without a valid credential to sign in with one.
const challenge = `Basic realm="Fastploy Registry"`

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
}

// Pulls serves wg0: every Server's containerd, and builds.
func (p *Proxy) Pulls() http.Handler {
	return http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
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
	now := time.Now
	if p.Now != nil {
		now = p.Now
	}
	role := RoleOf(key, authorization, now())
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
	p.forward(escaped).ServeHTTP(response, request)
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
