package runtime

import (
	"context"
	"encoding/base64"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/containerd/containerd/v2/core/remotes/docker"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

func TestTheComputesRegistryIsReachedWhereTheNetworkDocumentSaysOverWg0(t *testing.T) {
	defaults := func(host string) ([]docker.RegistryHost, error) {
		return []docker.RegistryHost{{Host: "default:" + host, Scheme: "https"}}, nil
	}
	credential := &v1.RegistryCredential{Host: ComputeRegistry, Username: "pull", Password: "secret"}
	address := ""
	hosts := computeRegistryHosts(defaults, credential, func() string { return address })

	if found, err := hosts("ghcr.io"); err != nil || found[0].Host != "default:ghcr.io" {
		t.Fatalf("another registry: %+v %v", found, err)
	}
	if _, err := hosts(ComputeRegistry); err == nil || !strings.Contains(err.Error(), "does not know where") {
		t.Fatalf("before the network document names the registry: %v", err)
	}
	address = "10.192.0.5:5000"
	found, err := hosts(ComputeRegistry)
	if err != nil || len(found) != 1 || found[0].Host != address || found[0].Scheme != "http" ||
		found[0].Path != "/v2" || found[0].Authorizer == nil {
		t.Fatalf("the Compute's registry: %+v %v", found, err)
	}
	if !onComputeRegistry(ComputeRegistry+"/app-a@sha256:"+strings.Repeat("a", 64)) ||
		onComputeRegistry("docker.io/library/redis") {
		t.Fatal("which images are the Compute's")
	}
}

func TestAFailedPullFromTheComputesRegistrySaysWhyInTheRegistrysWords(t *testing.T) {
	sentence := "The image registry's storage credential expired at 2026-12-10T12:00:00Z and no new one has arrived."
	status := http.StatusServiceUnavailable
	server := httptest.NewServer(http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		username, password, _ := request.BasicAuth()
		if request.URL.Path != "/v2/" || username != "pull" || password != "secret" {
			response.WriteHeader(http.StatusUnauthorized)
			return
		}
		response.WriteHeader(status)
		_, _ = response.Write([]byte(`{"errors":[{"code":"UNAVAILABLE","message":"` + sentence + `"}]}`))
	}))
	defer server.Close()
	address := strings.TrimPrefix(server.URL, "http://")
	registry := func() string { return address }
	credential := &v1.RegistryCredential{Host: ComputeRegistry, Username: "pull", Password: "secret"}
	pulled := errors.New("unexpected status from HEAD request: 503 Service Unavailable")

	err := computeRegistryRefusal(context.Background(), registry, credential, pulled)
	if !errors.Is(err, pulled) || !strings.Contains(err.Error(), "the Compute's registry cannot send images: "+sentence) {
		t.Fatalf("an expired credential: %v", err)
	}
	status = http.StatusOK
	if err := computeRegistryRefusal(context.Background(), registry, credential, pulled); err != pulled {
		t.Fatalf("a registry that serves: %v", err)
	}
	if err := computeRegistryRefusal(context.Background(), func() string { return "" }, credential, pulled); err != pulled {
		t.Fatalf("without an address: %v", err)
	}
}

func TestTheRegistryOfTheDocumentIsOpenedWithItsKeyAndCredential(t *testing.T) {
	s := newSealer(t)
	now := time.Date(2026, 12, 7, 12, 0, 0, 0, time.UTC)
	store := credentialsStore(t, s, &now)
	expires := now.Add(72 * time.Hour)
	registryCredential := storageCredential(t, s, v1.StorageConsumerRegistry, RegistrySubject, &expires)
	key := strings.Repeat("k", 64)
	redeployed := "2026-12-07T13:00:00Z"
	registry := &v1.ComputeRegistry{Image: "registry:3.1.2@sha256:" + strings.Repeat("d", 64),
		SealedKey: base64.StdEncoding.EncodeToString(s.served[s.sealBytes(t, []byte(key))]), RedeployedAt: &redeployed}
	execute := func(document v1.StorageCredentials) string {
		revision := "sha256:1"
		return store.Execute(context.Background(), v1.Work{Revision: &revision}, &document).Error
	}

	if message := execute(v1.StorageCredentials{Registry: registry}); !strings.Contains(message,
		"without the registry's storage credential") {
		t.Fatalf("a registry without its credential: %q", message)
	}
	unpinned := *registry
	unpinned.Image = "registry:3"
	if message := execute(v1.StorageCredentials{Credentials: []v1.StorageCredential{registryCredential},
		Registry: &unpinned}); !strings.Contains(message, "not pinned to a digest") {
		t.Fatalf("an image by tag: %q", message)
	}
	short := *registry
	short.SealedKey = base64.StdEncoding.EncodeToString(s.served[s.sealBytes(t, []byte("short"))])
	if message := execute(v1.StorageCredentials{Credentials: []v1.StorageCredential{registryCredential},
		Registry: &short}); !strings.Contains(message, "shorter than 32 bytes") {
		t.Fatalf("a short key: %q", message)
	}
	if run, err := store.Registry(); run != nil || err != nil {
		t.Fatalf("before a document runs it: %+v %v", run, err)
	}
	if message := execute(v1.StorageCredentials{Credentials: []v1.StorageCredential{registryCredential},
		Registry: registry}); message != "" {
		t.Fatalf("the registry's document was refused: %s", message)
	}
	run, err := store.Registry()
	if err != nil || string(run.Key) != key || run.Image != registry.Image || run.Storage.Key.SecretAccessKey != storageSecret ||
		!run.RedeployedAt.Equal(time.Date(2026, 12, 7, 13, 0, 0, 0, time.UTC)) {
		t.Fatalf("the registry: %+v %v", run, err)
	}
	// Past its credential's expiry it still opens: the registry runs on, and says why it cannot serve.
	now = expires.Add(time.Hour)
	if run, err := store.Registry(); err != nil || run == nil {
		t.Fatalf("after the expiry: %v", err)
	}
}
