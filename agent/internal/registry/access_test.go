package registry

import (
	"encoding/base64"
	"encoding/json"
	"net/url"
	"os"
	"strconv"
	"strings"
	"testing"
	"time"
)

// These tables mirror src/server/utils/registry-credentials.utils.unit.spec.ts, so a build credential
// reaches here exactly what the control plane grants it.

var (
	testKey = []byte(strings.Repeat("a", 64))
	now     = time.Date(2026, 10, 22, 12, 0, 0, 0, time.UTC)
	digest  = "sha256:" + strings.Repeat("b", 64)
)

func basicOf(username, password string) string {
	return "Basic " + base64.StdEncoding.EncodeToString([]byte(username+":"+password))
}

func signed(username string) string { return basicOf(username, Password(testKey, username)) }

// buildName and buildPrint are the build's name, which is its image's tag, and its fingerprint.
var (
	buildName  = "b0123456789ab"
	buildPrint = strings.Repeat("f", 64)
)

func buildUsername(appID string, expires time.Time) string { return attemptUsername(appID, 1, expires) }

func attemptUsername(appID string, attempt int, expires time.Time) string {
	return "build/" + appID + "/" + buildName + "/" + strconv.Itoa(attempt) + "/" + buildPrint + "/" +
		strconv.FormatInt(expires.Unix(), 10)
}

func buildOf(appID string, expiresIn time.Duration) string {
	return signed(buildUsername(appID, now.Add(expiresIn)))
}

var (
	admin  = signed("admin")
	pull   = signed("pull")
	buildA = buildOf("app-a", time.Minute)
)

type check struct {
	admin         bool
	method        string
	path          string
	query         url.Values
	authorization string
}

func decide(c check) Decision {
	method := c.method
	if method == "" {
		method = "GET"
	}
	return Decide(Request{Admin: c.admin, Method: method, Path: c.path, Query: c.query},
		RoleOf(testKey, c.authorization, now))
}

func expect(t *testing.T, want Decision, checks ...check) {
	t.Helper()
	for _, c := range checks {
		if got := decide(c); got != want {
			t.Errorf("%s %s (admin %v) as %q: %d, want %d", c.method, c.path, c.admin, c.authorization, got, want)
		}
	}
}

// The control plane's and the Agent's credentials agree byte for byte (vectors/registry-credentials.json, which
// src/server/utils/registry-credentials.utils.unit.spec.ts reads too).
func TestPasswordsMatchTheControlPlanes(t *testing.T) {
	data, err := os.ReadFile("../../protocol/v1/testdata/vectors/registry-credentials.json")
	if err != nil {
		t.Fatal(err)
	}
	var vectors struct {
		Key         string `json:"key"`
		Credentials []struct {
			Username string `json:"username"`
			Password string `json:"password"`
		} `json:"credentials"`
	}
	if err := json.Unmarshal(data, &vectors); err != nil {
		t.Fatal(err)
	}
	for _, credential := range vectors.Credentials {
		if got := Password([]byte(vectors.Key), credential.Username); got != credential.Password {
			t.Errorf("%s: %s, want %s", credential.Username, got, credential.Password)
		}
	}
	if Password([]byte("another key"), "pull") == Password(testKey, "pull") {
		t.Error("two keys sign alike")
	}
}

func TestAsksARequestWithoutAValidCredentialToSignIn(t *testing.T) {
	expect(t, Unauthenticated,
		check{path: "/v2/"},
		check{path: "/v2/", authorization: "Bearer token"},
		check{path: "/v2/", authorization: "Basic !!!"},
		check{path: "/v2/", authorization: basicOf("pull", "wrong")},
		check{path: "/v2/", authorization: basicOf("someone", "else")},
		check{path: "/v2/", authorization: basicOf(":", "")},
	)
	if RoleOf(nil, pull, now) != nil {
		t.Error("without its key the registry lets somebody in")
	}
}

func TestLetsTheControlPlaneDoAnythingThroughAgent80AndNothingOverWg0(t *testing.T) {
	mount := url.Values{"mount": {digest}, "from": {"app-a"}}
	expect(t, Allowed,
		check{admin: true, path: "/v2/_catalog", authorization: admin},
		check{admin: true, method: "DELETE", path: "/v2/app-b/manifests/" + digest, authorization: admin},
		check{admin: true, method: "POST", path: "/v2/app-b/blobs/uploads/", query: mount, authorization: admin},
	)
	expect(t, Denied,
		check{path: "/v2/app-a/manifests/latest", authorization: admin},
		check{admin: true, path: "/v2/app-a/manifests/latest", authorization: pull},
		check{admin: true, path: "/v2/app-a/manifests/latest", authorization: buildA},
	)
}

func TestLetsServersReadAnyAppsImagesAndChangeNone(t *testing.T) {
	expect(t, Allowed,
		check{path: "/v2/", authorization: pull},
		check{path: "/v2/app-b/manifests/build-1", authorization: pull},
		check{method: "HEAD", path: "/v2/app-b/blobs/" + digest, authorization: pull},
	)
	expect(t, Denied,
		check{method: "PUT", path: "/v2/app-b/manifests/latest", authorization: pull},
		check{method: "POST", path: "/v2/app-b/blobs/uploads/", authorization: pull},
		check{path: "/v2/app-b/blobs/uploads/123e4567", authorization: pull},
		check{method: "DELETE", path: "/v2/app-b/blobs/" + digest, authorization: pull},
		check{path: "/v2/_catalog", authorization: pull},
		check{path: "/v2/app-b/tags/list", authorization: pull},
	)
}

func TestLetsABuildPullItsAppsImagesAndPushItsOwnImageAndTheAppsCaches(t *testing.T) {
	expect(t, Allowed,
		check{path: "/v2/", authorization: buildA},
		check{path: "/v2/app-a/manifests/buildcache", authorization: buildA},
		check{method: "PUT", path: "/v2/app-a/manifests/" + buildName, authorization: buildA},
		// One platform's manifest of its image, which its digest decides.
		check{method: "PUT", path: "/v2/app-a/manifests/" + digest, authorization: buildA},
		check{method: "PUT", path: "/v2/app-a/manifests/buildcache", authorization: buildA},
		check{method: "PUT", path: "/v2/app-a/manifests/buildcache-" + buildPrint, authorization: buildA},
		check{method: "HEAD", path: "/v2/app-a/blobs/" + digest, authorization: buildA},
		check{method: "POST", path: "/v2/app-a/blobs/uploads/", authorization: buildA},
		check{method: "PATCH", path: "/v2/app-a/blobs/uploads/123e4567-e89b-12d3-a456-426614174000",
			query: url.Values{"_state": {"abc"}}, authorization: buildA},
		check{path: "/v2/app-a/tags/list", authorization: buildA},
		// A layer it pushed before, such as from its cache, mounts from its own repository.
		check{method: "POST", path: "/v2/app-a/blobs/uploads/", query: url.Values{"mount": {digest}, "from": {"app-a"}},
			authorization: buildA},
	)
}

func TestKeepsABuildFromEveryOtherBuildsImage(t *testing.T) {
	manifests := "/v2/app-a/manifests/"
	expect(t, Denied,
		check{method: "PUT", path: manifests + "b0123456789ac", authorization: buildA},
		check{method: "PUT", path: manifests + "latest", authorization: buildA},
		check{method: "PUT", path: manifests + buildName + "x", authorization: buildA},
		check{method: "PUT", path: manifests + "buildcache-" + strings.Repeat("e", 64), authorization: buildA},
		check{method: "PUT", path: manifests + "sha512:" + strings.Repeat("b", 128), authorization: buildA},
		check{method: "POST", path: manifests + buildName, authorization: buildA},
		check{method: "DELETE", path: manifests + buildName, authorization: buildA},
		check{method: "DELETE", path: "/v2/app-a/blobs/" + digest, authorization: buildA},
		check{method: "PUT", path: "/v2/app-a/blobs/" + digest, authorization: buildA},
	)
}

func TestKeepsABuildOutOfEveryOtherAppsRepository(t *testing.T) {
	expect(t, Denied,
		check{path: "/v2/app-b/manifests/build-1", authorization: buildA},
		check{path: "/v2/app-b/blobs/" + digest, authorization: buildA},
		check{method: "PUT", path: "/v2/app-b/manifests/buildcache", authorization: buildA},
		check{method: "POST", path: "/v2/app-b/blobs/uploads/", authorization: buildA},
		check{path: "/v2/_catalog", authorization: buildA},
		check{path: "/v2/app-a/nested/manifests/latest", authorization: buildA},
		check{method: "DELETE", path: "/v2/app-a/manifests/latest", authorization: buildA},
	)
	// Mounting another App's blob into its own repository would copy that App's layers.
	for _, query := range []url.Values{
		{"mount": {digest}, "from": {"app-b"}},
		{"mount": {digest}},
		{"mount": {digest}, "from": {"app-a", "app-b"}},
		{"mount": {digest, digest}, "from": {"app-a"}},
	} {
		expect(t, Denied, check{method: "POST", path: "/v2/app-a/blobs/uploads/", query: query, authorization: buildA})
	}
}

// Fastploy's own images (fastploy/postgres): every Server pulls them over wg0, with or without a
// credential, and only the control plane, through agent:80, writes them.
func TestLetsEveryServerPullTheSharedImagesAndOnlyTheControlPlanePushThem(t *testing.T) {
	shared := "/v2/fastploy/postgres"
	expect(t, Allowed,
		check{path: shared + "/manifests/" + digest},
		check{method: "HEAD", path: shared + "/manifests/sha256-" + strings.Repeat("c", 64)},
		check{path: shared + "/blobs/" + digest},
		check{path: shared + "/manifests/" + digest, authorization: pull},
		check{method: "HEAD", path: shared + "/blobs/" + digest, authorization: buildA},
		check{admin: true, method: "PUT", path: shared + "/manifests/18.7", authorization: admin},
		check{admin: true, method: "POST", path: shared + "/blobs/uploads/", authorization: admin},
		check{admin: true, path: shared + "/tags/list", authorization: admin},
	)
	expect(t, Unauthenticated,
		check{method: "PUT", path: shared + "/manifests/18.7"},
		check{method: "POST", path: shared + "/blobs/uploads/"},
		check{path: shared + "/tags/list"},
		check{path: "/v2/app-a/manifests/latest"},
		check{path: "/v2/fastploy/postgres/../../app-a/manifests/latest"},
		check{admin: true, path: shared + "/manifests/" + digest},
	)
	expect(t, Denied,
		check{method: "PUT", path: shared + "/manifests/18.7", authorization: pull},
		check{method: "POST", path: shared + "/blobs/uploads/", authorization: pull},
		check{method: "PUT", path: shared + "/manifests/18.7", authorization: buildA},
		check{method: "POST", path: shared + "/blobs/uploads/", authorization: buildA},
		check{method: "POST", path: "/v2/app-a/blobs/uploads/", query: url.Values{"mount": {digest},
			"from": {"fastploy/postgres"}}, authorization: buildA},
		check{method: "DELETE", path: shared + "/manifests/" + digest, authorization: pull},
		check{path: shared + "/manifests/18.7", authorization: admin},
		check{path: "/v2/other/postgres/manifests/" + digest, authorization: pull},
	)
}

func TestRefusesABuildCredentialThatExpiredOrWasChanged(t *testing.T) {
	expect(t, Unauthenticated, check{path: "/v2/app-a/manifests/x", authorization: buildOf("app-a", -time.Second)})
	username := buildUsername("app-a", now.Add(time.Minute))
	password := Password(testKey, username)
	other := buildUsername("app-b", now.Add(time.Minute))
	expect(t, Unauthenticated,
		check{path: "/v2/app-b/manifests/x", authorization: basicOf(other, password)},
		check{path: "/v2/app-a/manifests/x", authorization: basicOf(username, Password([]byte("another-key"), username))},
		check{path: "/v2/App/manifests/x", authorization: buildOf("App", time.Minute)},
		// A credential names the one build it is for.
		check{path: "/v2/app-a/manifests/x", authorization: signed("build/app-a/" + strconv.FormatInt(now.Unix()+60, 10))},
	)
}

func TestRefusesAPathThatIsNotCleanSoDistributionRoutesThePathChecked(t *testing.T) {
	expect(t, Denied,
		check{path: "/v2/app-b/../app-a/manifests/x", authorization: buildA},
		check{path: "/v2/app-a%2Fmanifests/x", authorization: buildA},
		check{admin: true, path: "/v2//_catalog", authorization: admin},
		check{admin: true, path: "/v2/./_catalog", authorization: admin},
		check{admin: true, path: "", authorization: admin},
	)
}
