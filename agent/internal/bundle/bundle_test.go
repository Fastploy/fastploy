package bundle

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	"github.com/fastploy/fastploy/agent/internal/release"
)

var issued = time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC)

// fixture is a signed release that pins a bundle, served from files.
type fixture struct {
	keys    release.Keys
	private ed25519.PrivateKey
	files   map[string][]byte
	fetched []string
	payload v1.BundleApply
}

// shipped is a component with a binary for each architecture.
func shipped(version string) Component {
	return Component{Version: version, Binaries: map[string]Binary{
		"amd64": {SHA256: strings.Repeat("a", 64), Size: 1},
		"arm64": {SHA256: strings.Repeat("b", 64), Size: 2},
	}}
}

// program is the release file of a runtime component's binary for an architecture.
func program(name, architecture string) []byte { return []byte(name + " for " + architecture) }

// built is a runtime component whose binaries are program's.
func built(name, version string) Component {
	binaries := map[string]Binary{}
	for _, architecture := range Architectures {
		data := program(name, architecture)
		binaries[architecture] = Binary{SHA256: digest(data), Size: int64(len(data))}
	}
	return Component{Version: version, Binaries: binaries}
}

// pending is a runtime component this release pins by version only.
func pending(version string) Component {
	return Component{Version: version, Binaries: map[string]Binary{}}
}

func newFixture(t *testing.T, mutate func(*Bundle)) *fixture {
	t.Helper()
	public, private, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	f := &fixture{keys: release.Keys{public}, private: private, files: map[string][]byte{}}
	bundle := Bundle{Schema: 1, Version: "0.8.0", IssuedAt: issued, ExpiresAt: issued.Add(Validity),
		Agent: shipped("0.8.0"),
		Runtime: Runtime{Containerd: built("containerd", "v2.4.3"), Shim: built("containerd-shim-runc-v2", "v2.4.3"),
			Runc: pending("v1.6.0"), Proxy: pending("0.8.0"), Init: pending("0.8.0")}}
	if mutate != nil {
		mutate(&bundle)
	}
	for name := range bundle.Runtime.components() {
		for _, architecture := range Architectures {
			f.files["/v1/releases/0.62.0/"+name+"-linux-"+architecture] = program(name, architecture)
		}
	}
	raw, err := json.Marshal(bundle)
	if err != nil {
		t.Fatal(err)
	}
	f.files["/v1/releases/0.62.0/bundle.json"] = raw
	f.payload = f.sign(t, release.BundlePin{Version: bundle.Version, SHA256: digest(raw)})
	return f
}

func (f *fixture) sign(t *testing.T, pin release.BundlePin) v1.BundleApply {
	t.Helper()
	manifest, err := json.Marshal(release.Manifest{Version: "0.62.0", Artifacts: map[string]release.Artifact{}, Bundle: &pin})
	if err != nil {
		t.Fatal(err)
	}
	return v1.BundleApply{Version: pin.Version, Release: base64.StdEncoding.EncodeToString(manifest),
		ReleaseSignature: base64.StdEncoding.EncodeToString(ed25519.Sign(f.private, manifest))}
}

func (f *fixture) fetch(_ context.Context, target string, limit int64) ([]byte, error) {
	f.fetched = append(f.fetched, target)
	data, ok := f.files[target]
	if !ok {
		return nil, fmt.Errorf("404 %s", target)
	}
	if int64(len(data)) > limit {
		return nil, errors.New("too large")
	}
	return data, nil
}

type server struct {
	store  Store
	now    time.Time
	synced bool
	// runtime is each directory the runtime was installed from; refuse fails it, and broken fails the runtime of
	// that bundle version alone.
	runtime []string
	refuse  error
	broken  string
}

func (s *server) installed(_ context.Context, directory string) error {
	s.runtime = append(s.runtime, directory)
	if s.broken != "" && filepath.Base(directory) == s.broken {
		return errors.New("a container could not drop to an unprivileged user")
	}
	return s.refuse
}

func newServer(t *testing.T) *server {
	t.Helper()
	return &server{store: Store{Directory: filepath.Join(t.TempDir(), "bundle")}, now: issued.Add(time.Hour),
		synced: true}
}

func (s *server) applier(f *fixture) *Applier {
	return &Applier{Store: s.store, Keys: f.keys, Fetch: f.fetch, Now: func() time.Time { return s.now },
		ClockSynchronized: func(context.Context) bool { return s.synced }, Architecture: "amd64",
		Installed: s.installed}
}

func (s *server) apply(f *fixture, payload v1.BundleApply) (string, string) {
	outcome := s.applier(f).Execute(context.Background(), v1.Work{}, &payload)
	return outcome.State, outcome.Error + outcome.Output
}

func TestABundleIsInstalledOnceAndKept(t *testing.T) {
	f, s := newFixture(t, nil), newServer(t)
	state, message := s.apply(f, f.payload)
	if state != v1.ResultSucceeded || message != "Server bundle 0.8.0 installed." {
		t.Fatalf("%s: %s", state, message)
	}
	installed, err := s.store.Installed()
	if err != nil || installed == nil || installed.Version != "0.8.0" {
		t.Fatalf("installed %+v %v", installed, err)
	}
	info, err := os.Stat(filepath.Join(s.store.Directory, "0.8.0", "bundle.json"))
	if err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("stored bundle %v %v", info, err)
	}

	// The same document again reads the installed bundle, without downloading anything.
	f.fetched = nil
	if state, message := s.apply(f, f.payload); state != v1.ResultSucceeded || len(f.fetched) != 0 {
		t.Fatalf("%s: %s after fetching %v", state, message, f.fetched)
	}

	// An install a crash cut short left its staging directory: the next install deletes it.
	leftover := filepath.Join(s.store.Directory, ".install-1234")
	if err := os.MkdirAll(leftover, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := s.store.Install(Bundle{Version: "0.8.0"}, f.files["/v1/releases/0.62.0/bundle.json"], nil); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(leftover); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("the staging directory is still there: %v", err)
	}
}

// The bundle brings the runtime's programs for the Server's architecture, each checked against its pin, kept
// beside bundle.json and handed to the runtime's install each time.
func TestABundleBringsTheRuntimesProgramsForTheServersArchitecture(t *testing.T) {
	f, s := newFixture(t, nil), newServer(t)
	if _, _, err := s.store.Source("amd64"); !errors.Is(err, ErrNoBundle) {
		t.Fatalf("before the first bundle: %v", err)
	}
	if state, message := s.apply(f, f.payload); state != v1.ResultSucceeded {
		t.Fatalf("%s: %s", state, message)
	}
	want := []string{"/v1/releases/0.62.0/bundle.json", "/v1/releases/0.62.0/containerd-linux-amd64",
		"/v1/releases/0.62.0/containerd-shim-runc-v2-linux-amd64"}
	if strings.Join(sortedCopy(f.fetched), " ") != strings.Join(want, " ") {
		t.Fatalf("fetched %v", f.fetched)
	}
	directory, bundle, err := s.store.Source("amd64")
	if err != nil || bundle.Version != "0.8.0" || directory != filepath.Join(s.store.Directory, "0.8.0") {
		t.Fatalf("source %q %+v %v", directory, bundle, err)
	}
	for _, name := range []string{"containerd", "containerd-shim-runc-v2"} {
		if data, err := os.ReadFile(filepath.Join(directory, name)); err != nil || string(data) != string(program(name, "amd64")) {
			t.Fatalf("%s: %q %v", name, data, err)
		}
	}
	if _, err := os.Stat(filepath.Join(directory, "runc")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("runc, which this bundle does not ship, is there: %v", err)
	}
	if len(s.runtime) != 1 || s.runtime[0] != directory {
		t.Fatalf("the runtime was installed from %v", s.runtime)
	}

	// A kept program that changed on disk is no source, and the next bundle.apply downloads only it again.
	if err := os.WriteFile(filepath.Join(directory, "containerd"), []byte("changed"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, _, err := s.store.Source("amd64"); !errors.Is(err, ErrNoBundle) {
		t.Fatalf("a changed program: %v", err)
	}
	f.fetched = nil
	if state, message := s.apply(f, f.payload); state != v1.ResultSucceeded ||
		strings.Join(f.fetched, " ") != "/v1/releases/0.62.0/containerd-linux-amd64" {
		t.Fatalf("%s: %s after fetching %v", state, message, f.fetched)
	}
	if _, _, err := s.store.Source("amd64"); err != nil {
		t.Fatal(err)
	}

	// The runtime's install failing fails the work, with the bundle kept.
	s.refuse = errors.New("systemctl restart failed")
	if state, message := s.apply(f, f.payload); state != v1.ResultFailed ||
		message != "the Server bundle 0.8.0 is installed, but its runtime is not: systemctl restart failed" {
		t.Fatalf("%s: %s", state, message)
	}
}

func TestAProgramThatDiffersFromItsPinIsRefusedAndChangesNothing(t *testing.T) {
	for name, file := range map[string][]byte{"one changed byte": []byte("containerd for amd65"),
		"one byte more": []byte("containerd for amd644")} {
		f, s := newFixture(t, nil), newServer(t)
		f.files["/v1/releases/0.62.0/containerd-linux-amd64"] = file
		state, message := s.apply(f, f.payload)
		if state != v1.ResultFailed || !strings.Contains(message, "containerd-linux-amd64") ||
			!strings.Contains(message, "does not match the signed release") && !strings.Contains(message, "too large") {
			t.Fatalf("%s: %s: %s", name, state, message)
		}
		if installed, _ := s.store.Installed(); installed != nil || len(s.runtime) != 0 {
			t.Fatalf("%s: a changed program changed the Server", name)
		}
	}
}

func sortedCopy(values []string) []string {
	sorted := append([]string(nil), values...)
	slices.Sort(sorted)
	return sorted
}

func TestOneChangedByteFailsVerification(t *testing.T) {
	f, s := newFixture(t, nil), newServer(t)
	target := "/v1/releases/0.62.0/bundle.json"
	// One byte that keeps the file valid: a runc release that differs by one character.
	changed := []byte(strings.Replace(string(f.files[target]), "v1.6.0", "v1.6.1", 1))
	if string(changed) == string(f.files[target]) {
		t.Fatal("nothing changed")
	}
	f.files[target] = changed
	state, message := s.apply(f, f.payload)
	if state != v1.ResultFailed || !strings.Contains(message, "does not match the signed release") {
		t.Fatalf("%s: %s", state, message)
	}
	if installed, _ := s.store.Installed(); installed != nil {
		t.Fatal("a changed bundle changed the Server")
	}
}

// A stored bundle that changed on disk is downloaded and verified again rather than refused for good.
func TestACorruptedStoredBundleIsDownloadedAgain(t *testing.T) {
	f, s := newFixture(t, nil), newServer(t)
	if state, _ := s.apply(f, f.payload); state != v1.ResultSucceeded {
		t.Fatal(state)
	}
	stored := filepath.Join(s.store.Directory, "0.8.0", "bundle.json")
	if err := os.WriteFile(stored, []byte("changed"), 0o600); err != nil {
		t.Fatal(err)
	}
	f.fetched = nil
	if state, message := s.apply(f, f.payload); state != v1.ResultSucceeded || len(f.fetched) != 1 {
		t.Fatalf("%s: %s after fetching %v", state, message, f.fetched)
	}
	if data, _ := os.ReadFile(stored); string(data) != string(f.files["/v1/releases/0.62.0/bundle.json"]) {
		t.Fatalf("stored %q", data)
	}
}

// reissue is the fixture's bundle issued again at issuedAt: the same version, other bytes and expiry.
func reissue(t *testing.T, f *fixture, issuedAt time.Time) *fixture {
	t.Helper()
	again := newFixture(t, func(b *Bundle) { b.IssuedAt, b.ExpiresAt = issuedAt, issuedAt.Add(Validity) })
	again.keys, again.private = f.keys, f.private
	again.payload = again.sign(t, release.BundlePin{Version: "0.8.0",
		SHA256: digest(again.files["/v1/releases/0.62.0/bundle.json"])})
	return again
}

// A bundle of the same version issued later replaces the installed one, so its expiry moves on; one issued
// earlier is refused, so a replayed older release never brings an older bundle back.
func TestABundleIssuedAgainReplacesTheInstalledOneButNeverAnOlderOne(t *testing.T) {
	f, s := newFixture(t, nil), newServer(t)
	if state, _ := s.apply(f, f.payload); state != v1.ResultSucceeded {
		t.Fatal(state)
	}
	older := reissue(t, f, issued.Add(-time.Hour))
	if state, message := s.apply(older, older.payload); state != v1.ResultFailed ||
		!strings.Contains(message, "older than the installed") {
		t.Fatalf("%s: %s", state, message)
	}
	later := reissue(t, f, issued.Add(time.Hour))
	if state, message := s.apply(later, later.payload); state != v1.ResultSucceeded {
		t.Fatalf("%s: %s", state, message)
	}
	installed, _ := s.store.Installed()
	if installed.SHA256 != digest(later.files["/v1/releases/0.62.0/bundle.json"]) {
		t.Fatalf("installed %+v", installed)
	}
}

func TestABundleTheReleaseKeyDidNotSignIsRefusedWithoutDownload(t *testing.T) {
	f, s := newFixture(t, nil), newServer(t)
	forged := f.payload
	forged.ReleaseSignature = base64.StdEncoding.EncodeToString(make([]byte, ed25519.SignatureSize))
	unpinned := f.sign(t, release.BundlePin{Version: "0.9.0", SHA256: strings.Repeat("a", 64)})
	unpinned.Version = "0.8.0"
	for name, payload := range map[string]v1.BundleApply{"forged": forged, "another version": unpinned} {
		if state, message := s.apply(f, payload); state != v1.ResultFailed || !strings.Contains(message, "refused it") {
			t.Fatalf("%s: %s: %s", name, state, message)
		}
	}
	if len(f.fetched) != 0 {
		t.Fatalf("downloaded %v", f.fetched)
	}
}

// The clock is injected: the expiry is checked against it, never against the test machine's.
func TestAnExpiredBundleIsRefusedAndTheInstalledOneKeepsRunning(t *testing.T) {
	f, s := newFixture(t, nil), newServer(t)
	if state, _ := s.apply(f, f.payload); state != v1.ResultSucceeded {
		t.Fatal(state)
	}

	// A newer bundle that is already expired changes nothing on the Server.
	expired := newFixture(t, func(b *Bundle) { b.Version = "0.9.0" })
	expired.keys, expired.private = f.keys, f.private
	expired.payload = expired.sign(t, release.BundlePin{Version: "0.9.0",
		SHA256: digest(expired.files["/v1/releases/0.62.0/bundle.json"])})
	s.now = issued.Add(Validity)
	state, message := s.apply(expired, expired.payload)
	if state != v1.ResultFailed || !strings.Contains(message, "expired at 2027-05-30T10:00:00Z") {
		t.Fatalf("%s: %s", state, message)
	}
	installed, err := s.store.Installed()
	if err != nil || installed.Version != "0.8.0" {
		t.Fatalf("installed %+v %v", installed, err)
	}

	// One second earlier it was still usable.
	s.now = issued.Add(Validity - time.Second)
	if state, message := s.apply(expired, expired.payload); state != v1.ResultSucceeded {
		t.Fatalf("%s: %s", state, message)
	}
}

func TestUsableRefusesAnExpiredBundleAndAnUnsynchronizedClock(t *testing.T) {
	bundle := Bundle{Version: "0.8.0", IssuedAt: issued, ExpiresAt: issued.Add(Validity)}
	cases := []struct {
		now    time.Time
		synced bool
		want   string
	}{
		{issued, true, ""},
		{issued.Add(Validity - time.Nanosecond), true, ""},
		{issued.Add(Validity), true, "expired"},
		{issued.Add(Validity + time.Hour), true, "expired"},
		{issued, false, "not synchronized"},
	}
	for _, c := range cases {
		err := bundle.Usable(c.now, c.synced)
		if c.want == "" && err != nil || c.want != "" && (!errors.Is(err, ErrExpired) || !strings.Contains(err.Error(), c.want)) {
			t.Errorf("Usable(%s, %v) = %v", c.now, c.synced, err)
		}
	}
}

func TestParseRefusesABundleOutOfItsShape(t *testing.T) {
	cases := map[string]func(*Bundle){
		"schema":                       func(b *Bundle) { b.Schema = 2 },
		"validity too long":            func(b *Bundle) { b.ExpiresAt = b.IssuedAt.Add(Validity + time.Second) },
		"expiry first":                 func(b *Bundle) { b.ExpiresAt = b.IssuedAt },
		"an Agent without binaries":    func(b *Bundle) { b.Agent = pending("0.8.0") },
		"an Agent without a version":   func(b *Bundle) { b.Agent.Version = "" },
		"a component without version":  func(b *Bundle) { b.Runtime.Init.Version = "latest" },
		"a missing component":          func(b *Bundle) { b.Runtime.Proxy = Component{} },
		"one architecture only":        func(b *Bundle) { delete(b.Runtime.Containerd.Binaries, "arm64") },
		"another architecture":         func(b *Bundle) { b.Runtime.Shim.Binaries["riscv64"] = b.Runtime.Shim.Binaries["amd64"] },
		"a binary without its SHA-256": func(b *Bundle) { b.Runtime.Containerd.Binaries["amd64"] = Binary{SHA256: "x", Size: 1} },
		"an empty binary":              func(b *Bundle) { b.Agent.Binaries["arm64"] = Binary{SHA256: strings.Repeat("c", 64)} },
	}
	for name, mutate := range cases {
		f := newFixture(t, mutate)
		raw := f.files["/v1/releases/0.62.0/bundle.json"]
		if _, err := Parse(raw, release.BundlePin{Version: "0.8.0", SHA256: digest(raw)}); err == nil {
			t.Errorf("%s: parsed", name)
		}
	}
	// The version names the bundle's directory in the store: one that is a path is refused even when the pin names it.
	for _, name := range []string{"../x", "0.8.0/../../etc", ""} {
		f := newFixture(t, func(b *Bundle) { b.Version = name })
		raw := f.files["/v1/releases/0.62.0/bundle.json"]
		if _, err := Parse(raw, release.BundlePin{Version: name, SHA256: digest(raw)}); err == nil {
			t.Errorf("parsed version %q", name)
		}
	}
	f := newFixture(t, nil)
	raw := append([]byte(`{"extra":1,`), f.files["/v1/releases/0.62.0/bundle.json"][1:]...)
	if _, err := Parse(raw, release.BundlePin{Version: "0.8.0", SHA256: digest(raw)}); err == nil {
		t.Error("parsed an unknown field")
	}
}

// The runtime's components are pinned by version until their artifacts ship, then by binary.
func TestTheRuntimeIsPinnedByVersionUntilItsBinariesShip(t *testing.T) {
	for name, runtime := range map[string]Runtime{
		"none shipped": {Containerd: pending("v2.4.3"), Shim: pending("v2.4.3"), Runc: pending("v1.6.0"),
			Proxy: pending("0.8.0"), Init: pending("0.8.0")},
		"all shipped": {Containerd: shipped("v2.4.3"), Shim: shipped("v2.4.3"), Runc: shipped("v1.6.0"),
			Proxy: shipped("0.8.0"), Init: shipped("0.8.0")},
	} {
		f := newFixture(t, func(b *Bundle) { b.Runtime = runtime })
		raw := f.files["/v1/releases/0.62.0/bundle.json"]
		bundle, err := Parse(raw, release.BundlePin{Version: "0.8.0", SHA256: digest(raw)})
		if err != nil || bundle.Runtime.Runc.Version != "v1.6.0" {
			t.Errorf("%s: %+v %v", name, bundle.Runtime, err)
		}
	}
}

// newer is the fixture's next bundle, 0.9.0 with a newer containerd, signed with the same key.
func newer(t *testing.T, f *fixture) *fixture {
	t.Helper()
	next := newFixture(t, func(b *Bundle) {
		b.Version, b.Agent = "0.9.0", shipped("0.9.0")
		b.IssuedAt, b.ExpiresAt = issued.Add(time.Hour), issued.Add(time.Hour+Validity)
		b.Runtime.Containerd = built("containerd", "v2.5.0")
	})
	next.keys, next.private = f.keys, f.private
	next.payload = next.sign(t, release.BundlePin{Version: "0.9.0",
		SHA256: digest(next.files["/v1/releases/0.62.0/bundle.json"])})
	return next
}

func kept(t *testing.T, store Store) []string {
	t.Helper()
	entries, err := os.ReadDir(store.Directory)
	if err != nil {
		t.Fatal(err)
	}
	var versions []string
	for _, entry := range entries {
		if entry.IsDir() {
			versions = append(versions, entry.Name())
		}
	}
	return versions
}

// A bundle whose runtime fails its check puts the bundle installed before back, its record and its runtime,
// and says so; once a later attempt passes, the bundle before stays kept beside it for the next one.
func TestARuntimeThatFailsItsCheckPutsTheBundleBeforeBack(t *testing.T) {
	f, s := newFixture(t, nil), newServer(t)
	if state, message := s.apply(f, f.payload); state != v1.ResultSucceeded {
		t.Fatalf("%s: %s", state, message)
	}
	next := newer(t, f)
	s.broken = "0.9.0"
	state, message := s.apply(next, next.payload)
	want := "the Server bundle 0.9.0 is installed, but its runtime is not: a container could not drop to an " +
		"unprivileged user, so the Server bundle 0.8.0 was restored"
	if state != v1.ResultFailed || message != want {
		t.Fatalf("%s: %s", state, message)
	}
	installed, err := s.store.Installed()
	if err != nil || installed == nil || installed.Version != "0.8.0" {
		t.Fatalf("installed %+v %v", installed, err)
	}
	if last := s.runtime[len(s.runtime)-1]; filepath.Base(last) != "0.8.0" {
		t.Fatalf("the runtime was last installed from %s", last)
	}
	if versions := kept(t, s.store); !slices.Equal(versions, []string{"0.8.0"}) {
		t.Fatalf("kept %v", versions)
	}

	s.broken = ""
	if state, message := s.apply(next, next.payload); state != v1.ResultSucceeded {
		t.Fatalf("%s: %s", state, message)
	}
	if versions := kept(t, s.store); !slices.Equal(versions, []string{"0.8.0", "0.9.0"}) {
		t.Fatalf("kept %v", versions)
	}
}

// A bundle whose runtime fails says so when the bundle before fails too once it is back.
func TestARuntimeThatFailsAgainAfterTheRollbackSaysSo(t *testing.T) {
	f, s := newFixture(t, nil), newServer(t)
	if state, message := s.apply(f, f.payload); state != v1.ResultSucceeded {
		t.Fatalf("%s: %s", state, message)
	}
	next := newer(t, f)
	s.refuse = errors.New("containerd does not answer")
	state, message := s.apply(next, next.payload)
	if state != v1.ResultFailed || !strings.HasSuffix(message,
		"; the Server bundle 0.8.0 was restored, but its runtime is not: containerd does not answer") {
		t.Fatalf("%s: %s", state, message)
	}
}
