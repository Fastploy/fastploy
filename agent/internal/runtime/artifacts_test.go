package runtime

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"filippo.io/age"
	"golang.org/x/sys/unix"

	"github.com/fastploy/fastploy/agent/internal/initproc"
	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

const secretValue = "correct horse battery staple"

// sealer is a Server's sealing key and a control plane that serves bundles sealed to it, by hash.
type sealer struct {
	identity *age.X25519Identity
	served   map[string][]byte
	fetched  []string
}

func newSealer(t *testing.T) *sealer {
	t.Helper()
	identity, err := age.GenerateX25519Identity()
	if err != nil {
		t.Fatal(err)
	}
	return &sealer{identity: identity, served: map[string][]byte{}}
}

func (s *sealer) seal(t *testing.T, bundle v1.SealedBundle) string {
	t.Helper()
	plain, err := v1.Encode(bundle)
	if err != nil {
		t.Fatal(err)
	}
	return s.sealBytes(t, plain)
}

func (s *sealer) sealBytes(t *testing.T, plain []byte) string {
	t.Helper()
	var sealed bytes.Buffer
	writer, err := age.Encrypt(&sealed, s.identity.Recipient())
	if err == nil {
		_, err = writer.Write(plain)
	}
	if err == nil {
		err = writer.Close()
	}
	if err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256(sealed.Bytes())
	hash := hex.EncodeToString(sum[:])
	s.served[hash] = sealed.Bytes()
	return hash
}

func (s *sealer) artifacts(t *testing.T) *Artifacts {
	t.Helper()
	return &Artifacts{Directory: t.TempDir(),
		Fetch: func(_ context.Context, id string) ([]byte, error) {
			s.fetched = append(s.fetched, id)
			hash, ok := strings.CutPrefix(id, "sealed.")
			if data, served := s.served[hash]; ok && served {
				return data, nil
			}
			return nil, errors.New("404 Not found")
		},
		Open: func(sealed []byte) ([]byte, error) {
			reader, err := age.Decrypt(bytes.NewReader(sealed), s.identity)
			if err != nil {
				return nil, err
			}
			return io.ReadAll(reader)
		}}
}

func testBundle() v1.SealedBundle {
	return v1.SealedBundle{
		Variables: []v1.Variable{{Name: "REDIS_PASSWORD", Value: secretValue}, {Name: "EMPTY", Value: ""}},
		Files:     []v1.SealedFile{{Path: "/etc/app/secret.txt", Mode: 0o440, Content: "c2VhbGVkIGZpbGU="}},
		Registry:  &v1.RegistryCredential{Host: "registry.example.com", Username: "deploy", Password: "pull-token"},
	}
}

func TestEnsureKeepsOnlyBundlesThatAreWhatTheirHashNames(t *testing.T) {
	s := newSealer(t)
	artifacts := s.artifacts(t)
	hash := s.seal(t, testBundle())
	if err := artifacts.Ensure(context.Background(), []string{hash}); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(artifacts.path(hash))
	if err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("the kept bundle: %v %v", info, err)
	}
	if kept, _ := os.ReadFile(artifacts.path(hash)); !bytes.Equal(kept, s.served[hash]) {
		t.Fatal("the bundle was not kept as it arrived")
	}
	if err := artifacts.Ensure(context.Background(), []string{hash}); err != nil || len(s.fetched) != 1 {
		t.Fatalf("a kept bundle was downloaded again: %v %v", s.fetched, err)
	}
	bundle, err := artifacts.Bundle(hash)
	if err != nil || bundle.Variables[0].Value != secretValue {
		t.Fatalf("opened %+v, %v", bundle, err)
	}

	other := s.seal(t, v1.SealedBundle{Variables: []v1.Variable{}, Files: []v1.SealedFile{}})
	s.served[other] = s.served[hash]
	if err := artifacts.Ensure(context.Background(), []string{other}); err == nil ||
		!strings.Contains(err.Error(), "not the one its hash names") {
		t.Fatalf("a bundle of another hash was kept: %v", err)
	}
	bad := s.sealBytes(t, []byte(`{"variables":[{"name":"A=B","value":"x"}],"files":[],"registry":null}`))
	if err := artifacts.Ensure(context.Background(), []string{bad}); err == nil || artifacts.Has(bad) {
		t.Fatalf("a bundle the Agent cannot run was kept: %v", err)
	}
	foreign := newSealer(t)
	sealedElsewhere := foreign.seal(t, testBundle())
	s.served[sealedElsewhere] = foreign.served[sealedElsewhere]
	if err := artifacts.Ensure(context.Background(), []string{sealedElsewhere}); err == nil {
		t.Fatal("a bundle sealed to another Server was kept")
	}
	if err := artifacts.Ensure(context.Background(), []string{strings.Repeat("0", 64)}); err == nil {
		t.Fatal("a bundle the control plane does not have was kept")
	}

	if err := os.WriteFile(filepath.Join(artifacts.Directory, "x.age.1.tmp"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := artifacts.Prune(map[string]bool{}); err != nil {
		t.Fatal(err)
	}
	if entries, _ := os.ReadDir(artifacts.Directory); len(entries) != 0 {
		t.Fatalf("pruned to %v", entries)
	}
}

func TestValidateBundleRefusesWhatAContainerCannotTake(t *testing.T) {
	ok := testBundle()
	if err := ValidateBundle(ok); err != nil {
		t.Fatal(err)
	}
	cases := map[string]func(b *v1.SealedBundle){
		"a name with =":          func(b *v1.SealedBundle) { b.Variables[0].Name = "A=B" },
		"a value with NUL":       func(b *v1.SealedBundle) { b.Variables[0].Value = "a\x00b" },
		"a name twice":           func(b *v1.SealedBundle) { b.Variables[1].Name = b.Variables[0].Name },
		"a relative path":        func(b *v1.SealedBundle) { b.Files[0].Path = "etc/app" },
		"an unclean path":        func(b *v1.SealedBundle) { b.Files[0].Path = "/etc/../app" },
		"the root":               func(b *v1.SealedBundle) { b.Files[0].Path = "/" },
		"Fastploy's own":         func(b *v1.SealedBundle) { b.Files[0].Path = initproc.EnvPath },
		"a path twice":           func(b *v1.SealedBundle) { b.Files = append(b.Files, b.Files[0]) },
		"a mode beyond 07777":    func(b *v1.SealedBundle) { b.Files[0].Mode = 0o10000 },
		"content that is not 64": func(b *v1.SealedBundle) { b.Files[0].Content = "not base64!" },
		"a registry without host": func(b *v1.SealedBundle) {
			b.Registry = &v1.RegistryCredential{Username: "u", Password: "p"}
		},
	}
	for name, change := range cases {
		bundle := testBundle()
		bundle.Files = slices.Clone(bundle.Files)
		change(&bundle)
		if err := ValidateBundle(bundle); err == nil {
			t.Errorf("%s was accepted", name)
		}
	}
}

func sealedReplica(id, hash string) v1.Replica {
	replica := testReplica(id)
	replica.Spec.Sealed = &hash
	replica.Spec.Args = &[]string{"redis-server", "--requirepass", "$(REDIS_PASSWORD)"}
	return replica
}

func TestASealedReplicaStartsThroughFastployInitWithItsVariablesInTmpfsOnly(t *testing.T) {
	s := newSealer(t)
	fake := newFakeRuntime()
	r := newTestReconciler(t, fake)
	r.Artifacts = s.artifacts(t)
	r.Secrets = Secrets{Directory: t.TempDir()}
	r.Init = "/usr/local/lib/fastploy/bin/fastploy-init"
	hash := s.seal(t, testBundle())
	runReconciler(t, r)

	revision := "1"
	payload := &v1.WorkloadsDesired{Replicas: []v1.Replica{sealedReplica("r-redis", hash)}}
	if outcome := r.Execute(context.Background(), v1.Work{Revision: &revision}, payload); outcome.State != v1.ResultSucceeded {
		t.Fatalf("outcome %+v", outcome)
	}
	eventually(t, "it runs", func() bool { return phaseOf(r, "r-redis") == v1.PhaseRunning })
	container, _ := fake.container("r-redis")
	if container.create.Init != r.Init || len(container.create.Mounts) != 2 ||
		container.create.Mounts[0].Destination != initproc.EnvPath ||
		container.create.Mounts[1].Destination != "/etc/app/secret.txt" {
		t.Fatalf("created %+v", container.create)
	}
	if !slices.Contains(fake.called(), "credential registry.example.com deploy") {
		t.Fatalf("the pull had no credential: %v", fake.called())
	}
	env, err := os.ReadFile(container.create.Mounts[0].Source)
	if err != nil || !strings.Contains(string(env), "REDIS_PASSWORD="+secretValue+"\x00") {
		t.Fatalf("the variables file: %q %v", env, err)
	}
	if file, _ := os.ReadFile(container.create.Mounts[1].Source); string(file) != "sealed file" {
		t.Fatalf("the file mount holds %q", file)
	}

	var gotEnv []initproc.Variable
	fake.exec = func(_ string, process ExecProcess) (Process, error) {
		gotEnv = process.Env
		return nil, errors.New("not run")
	}
	_, _ = r.ExecRuntime().Exec(context.Background(), "r-redis", ExecProcess{Command: []string{"env"},
		Env: []initproc.Variable{{Name: "TERM", Value: "xterm"}}})
	if !slices.Contains(gotEnv, initproc.Variable{Name: "REDIS_PASSWORD", Value: secretValue}) ||
		gotEnv[len(gotEnv)-1].Name != "TERM" {
		t.Fatalf("an exec'd process got %v", gotEnv)
	}

	for _, directory := range []string{r.Store.Directory, r.Artifacts.Directory} {
		assertNoPlainValue(t, directory, secretValue)
	}

	payload = &v1.WorkloadsDesired{Replicas: []v1.Replica{}}
	revision = "2"
	if outcome := r.Execute(context.Background(), v1.Work{Revision: &revision}, payload); outcome.State != v1.ResultSucceeded {
		t.Fatalf("outcome %+v", outcome)
	}
	eventually(t, "the container and its tmpfs are gone", func() bool {
		_, exists := fake.container("r-redis")
		return !exists && !r.Secrets.Prepared("r-redis")
	})
	if r.Artifacts.Has(hash) {
		t.Fatal("a bundle no Replica names was kept")
	}
}

func TestADocumentWhoseBundleCannotBeKeptIsRefused(t *testing.T) {
	s := newSealer(t)
	r := newTestReconciler(t, newFakeRuntime())
	revision := "1"
	missing := strings.Repeat("a", 64)
	payload := &v1.WorkloadsDesired{Replicas: []v1.Replica{sealedReplica("r-a", missing)}}
	if outcome := r.Execute(context.Background(), v1.Work{Revision: &revision}, payload); outcome.State != v1.ResultFailed {
		t.Fatalf("an Agent without artifacts took a sealed document: %+v", outcome)
	}
	r.Artifacts = s.artifacts(t)
	outcome := r.Execute(context.Background(), v1.Work{Revision: &revision}, payload)
	if outcome.State != v1.ResultFailed || !strings.Contains(outcome.Error, "downloaded") {
		t.Fatalf("a document whose bundle was not served: %+v", outcome)
	}
	if applied, _ := r.Store.Load(); applied != nil {
		t.Fatal("the document was kept without its bundle")
	}
	bad := strings.Repeat("A", 64)
	payload.Replicas[0].Spec.Sealed = &bad
	if err := Validate(*payload); err == nil {
		t.Fatal("a sealed bundle not named by its SHA-256 was accepted")
	}
}

func TestSecretsRefuseADirectoryOffTmpfs(t *testing.T) {
	directory := t.TempDir()
	var stat unix.Statfs_t
	if err := unix.Statfs(directory, &stat); err != nil || isTmpfs(stat) {
		t.Skip("the temporary directory is on tmpfs")
	}
	secrets := Secrets{Directory: directory, RequireTmpfs: true}
	if _, err := secrets.Prepare("r-a", testBundle(), nil); err == nil || !strings.Contains(err.Error(), "tmpfs") {
		t.Fatalf("variables were written off tmpfs: %v", err)
	}
}

// assertNoPlainValue fails when any file under directory holds value. A file or directory that goes while it walks,
// such as the snapshot of a container another test's reconciler removes, holds nothing.
func assertNoPlainValue(t *testing.T, directory, value string) {
	t.Helper()
	err := filepath.WalkDir(directory, func(path string, entry fs.DirEntry, err error) error {
		if errors.Is(err, fs.ErrNotExist) {
			return nil
		}
		if err != nil || entry.IsDir() {
			return err
		}
		data, err := os.ReadFile(path)
		if err == nil && bytes.Contains(data, []byte(value)) {
			t.Errorf("%s holds the plain value", path)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}
