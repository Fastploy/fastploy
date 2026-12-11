// Package registry runs the Compute's image registry on the one Server the control plane chooses: Distribution in a
// container of the Agent's own, stateless over the Compute's object storage, behind the auth proxy in this package,
// which checks every request with the credentials of src/server/utils/registry-credentials.utils.ts before
// Distribution, which checks none and listens on a Unix socket only the Agent reaches. Every Server's containerd pulls
// through the proxy over wg0; the control plane reaches it as admin through agent:80/v1/system/registry/.
package registry

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"net/url"
	"path"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
)

// The credentials (registry-credentials.utils.ts): a username and the HMAC-SHA256 of it under the Compute's registry
// key, base64url without padding.
const (
	// UsernameAdmin is the control plane, through agent:80 only, for anything.
	UsernameAdmin = "admin"
	// UsernamePull is every Server's containerd, to read images of any App.
	UsernamePull = "pull"
)

const repositoryPattern = `[a-z0-9]+(?:[._-][a-z0-9]+)*`

// SharedNamespace holds the images Fastploy itself ships to every Compute, such as its PostgreSQL bases and extension
// images, which the control plane copies from the release (`fastploy/postgres`). No App's
// repository is in it: an App's is its ID, one path segment.
const SharedNamespace = "fastploy"

// sharedCache is the tag of an App's layer cache; a build whose steps read variables caches under its fingerprint too
// (src/server/builds/build-script.utils.ts).
const sharedCache = "buildcache"

var (
	// buildUser is `build/<appId>/<build>/<attempt>/<fingerprint>/<expiry>`: one attempt of one build, which makes the
	// build's tag and writes its App's layer caches until the expiry in Unix seconds.
	buildUser      = regexp.MustCompile(`^build/(` + repositoryPattern + `)/(b[0-9a-f]{12})/[1-9][0-9]{0,2}/([0-9a-f]{64})/([0-9]{1,12})$`)
	repositoryPath = regexp.MustCompile(`^/v2/((?:` + SharedNamespace + `/)?` + repositoryPattern + `)/(manifests/` +
		`[A-Za-z0-9_.:-]+|blobs/[a-z0-9]+:[A-Za-z0-9=_-]+|blobs/uploads/[A-Za-z0-9=_.-]*|tags/list|` +
		`referrers/[a-z0-9]+:[A-Za-z0-9=_-]+)$`)
	readsPath      = regexp.MustCompile(`^(manifests/|blobs/[a-z0-9]+:)`)
	digestManifest = regexp.MustCompile(`^manifests/sha256:[0-9a-f]{64}$`)
	reads          = []string{"GET", "HEAD"}
	uploads        = []string{"GET", "HEAD", "POST", "PUT", "PATCH"}
)

// Password is username's password under key.
func Password(key []byte, username string) string {
	mac := hmac.New(sha256.New, key)
	mac.Write([]byte(username))
	return base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
}

// Kind is who a valid credential is.
type Kind string

// The kinds of credential.
const (
	KindAdmin Kind = "admin"
	KindPull  Kind = "pull"
	KindBuild Kind = "build"
)

// Role is a credential that verified: its kind and, for a build, its username, which no other attempt of the build has,
// its App's repository, the tag of the image it makes, the layer cache of its fingerprint, and when the credential
// expires.
type Role struct {
	Kind       Kind
	Username   string
	Repository string
	Tag        string
	Cache      string
	Expires    time.Time
}

// RoleOf is the role a Basic authorization proves under key at now, or nil for none: a missing, malformed, forged or
// expired credential, or no key.
func RoleOf(key []byte, authorization string, now time.Time) *Role {
	username, password, ok := basic(authorization)
	if !ok || len(key) == 0 {
		return nil
	}
	if !hmac.Equal([]byte(password), []byte(Password(key, username))) {
		return nil
	}
	switch username {
	case UsernameAdmin:
		return &Role{Kind: KindAdmin}
	case UsernamePull:
		return &Role{Kind: KindPull}
	}
	build := buildUser.FindStringSubmatch(username)
	if build == nil {
		return nil
	}
	expiry, err := strconv.ParseInt(build[4], 10, 64)
	if err != nil || expiry < now.Unix() {
		return nil
	}
	return &Role{Kind: KindBuild, Username: username, Repository: build[1], Tag: build[2],
		Cache: sharedCache + "-" + build[3], Expires: time.Unix(expiry, 0)}
}

func basic(authorization string) (string, string, bool) {
	if len(authorization) < 6 || !strings.EqualFold(authorization[:6], "basic ") {
		return "", "", false
	}
	decoded, err := base64.StdEncoding.DecodeString(strings.TrimSpace(authorization[6:]))
	if err != nil {
		return "", "", false
	}
	username, password, found := strings.Cut(string(decoded), ":")
	if !found || username == "" {
		return "", "", false
	}
	return username, password, true
}

// Decision is what the proxy does with a request.
type Decision int

// The decisions: no valid credential (401, which asks the client to sign in), a valid credential that may not do
// this (403), or let through to Distribution.
const (
	Unauthenticated Decision = iota
	Denied
	Allowed
)

// Request is what the decision reads of a request: whether it came through agent:80 (the control plane's way in),
// its method, its path as received (escaped) and its query.
type Request struct {
	Admin  bool
	Method string
	Path   string
	Query  url.Values
}

// Decide is the registry credentials' check:
//
//   - Through agent:80, only admin, which may do anything there; everything else comes over wg0, where admin may
//     not.
//   - pull reads manifests and blobs of any repository.
//   - build/<appId>/<build>/<attempt>/<fingerprint>/<expiry> reads only the repository appId until the expiry, uploads
//     blobs to it, and mounts a blob only from that same repository: mounting from another would copy that App's layers. It
//     writes two kinds of tag: its own, which the proxy lets it make once (Proxy.makeTag), and its App's layer caches.
//     Every other build's image stays what that build pushed.
//   - The shared namespace (`fastploy/…`) holds Fastploy's own images, public on ghcr.io too: over wg0 anyone reads
//     their manifests and blobs, with or without a credential, so every Server's containerd pulls a database's base
//     and its extension images without one. Only admin writes there: a build's repository is its App's, outside it.
//   - Nobody but admin lists the catalog. A path that is not already clean, such as one with `..`, `//` or an escaped
//     character, is refused, so Distribution routes exactly the path checked here.
func Decide(request Request, role *Role) Decision {
	if role == nil {
		if !request.Admin && sharedRead(request) {
			return Allowed
		}
		return Unauthenticated
	}
	if !clean(request.Path) {
		return Denied
	}
	if role.Kind == KindAdmin || request.Admin {
		if role.Kind == KindAdmin && request.Admin {
			return Allowed
		}
		return Denied
	}
	if request.Path == "/v2/" || request.Path == "/v2" {
		return allowedIf(slices.Contains(reads, request.Method))
	}
	return repositoryAccess(request, role)
}

func repositoryAccess(request Request, role *Role) Decision {
	match := repositoryPath.FindStringSubmatch(request.Path)
	if match == nil {
		return Denied
	}
	if sharedRead(request) {
		return Allowed
	}
	if role.Kind == KindPull {
		return allowedIf(readsPath.MatchString(match[2]) && slices.Contains(reads, request.Method))
	}
	if match[1] != role.Repository || !buildMay(request.Method, match[2], role) {
		return Denied
	}
	if _, mounts := request.Query["mount"]; mounts {
		from := request.Query["from"]
		return allowedIf(len(request.Query["mount"]) == 1 && len(from) == 1 && from[0] == role.Repository)
	}
	return Allowed
}

// buildMay says whether a build may send method to path, below its own repository.
func buildMay(method, path string, role *Role) bool {
	switch {
	case slices.Contains(reads, method):
		return true
	case strings.HasPrefix(path, "blobs/uploads/"):
		return slices.Contains(uploads, method)
	case method != "PUT":
		return false
	}
	// A manifest pushed by its digest, such as one platform's, can only be what its digest says.
	return digestManifest.MatchString(path) ||
		slices.Contains([]string{role.Tag, sharedCache, role.Cache}, strings.TrimPrefix(path, "manifests/"))
}

// sharedRead says whether the request reads a manifest or a blob of the shared namespace, at a clean path.
func sharedRead(request Request) bool {
	if !clean(request.Path) || !slices.Contains(reads, request.Method) {
		return false
	}
	match := repositoryPath.FindStringSubmatch(request.Path)
	return match != nil && strings.HasPrefix(match[1], SharedNamespace+"/") && readsPath.MatchString(match[2])
}

func allowedIf(allowed bool) Decision {
	if allowed {
		return Allowed
	}
	return Denied
}

// clean says whether an escaped path is already what it names: no escapes, no empty, `.` or `..` segment. Upload
// paths end in `/`.
func clean(escaped string) bool {
	if escaped == "" || strings.Contains(escaped, "%") {
		return false
	}
	cleaned := path.Clean(escaped)
	if strings.HasSuffix(escaped, "/") && cleaned != "/" {
		cleaned += "/"
	}
	return cleaned == escaped
}
