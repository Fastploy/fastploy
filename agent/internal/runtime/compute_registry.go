package runtime

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/containerd/containerd/v2/core/remotes/docker"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

// ComputeRegistry is the host every image of the Compute's own registry is named on: one Server runs the
// registry, and the control plane may move it, so no image names the Server. Each Agent reaches it where the network
// document says it answers now (netstack.Private.Registry), over wg0.
const ComputeRegistry = "registry.fastploy.internal"

// refusalTimeout bounds the one request that asks the Compute's registry why a pull failed.
const refusalTimeout = 10 * time.Second

func onComputeRegistry(ref string) bool { return strings.HasPrefix(ref, ComputeRegistry+"/") }

// computeRegistryHosts is defaults, with ComputeRegistry reached at registry's address in plain HTTP: wg0 is
// WireGuard, which already encrypts and authenticates every packet between the Servers. The pull credential answers
// only the Compute's registry, and lives in memory for the pull only.
func computeRegistryHosts(defaults docker.RegistryHosts, credential *v1.RegistryCredential,
	registry func() string) docker.RegistryHosts {
	return func(host string) ([]docker.RegistryHost, error) {
		if host != ComputeRegistry {
			return defaults(host)
		}
		address, err := computeRegistryAddress(registry)
		if err != nil {
			return nil, err
		}
		var opts []docker.AuthorizerOpt
		if credential != nil && credential.Host == ComputeRegistry {
			opts = append(opts, docker.WithAuthCreds(func(string) (string, string, error) {
				return credential.Username, credential.Password, nil
			}))
		}
		return []docker.RegistryHost{{
			Client:       http.DefaultClient,
			Authorizer:   docker.NewDockerAuthorizer(opts...),
			Host:         address,
			Scheme:       "http",
			Path:         "/v2",
			Capabilities: docker.HostCapabilityPull | docker.HostCapabilityResolve,
		}}, nil
	}
}

func computeRegistryAddress(registry func() string) (string, error) {
	if registry != nil {
		if address := registry(); address != "" {
			return address, nil
		}
	}
	return "", errors.New("this Server does not know where the Compute's registry runs yet: the control plane " +
		"sends its address with the network document")
}

// computeRegistryRefusal is why a pull from the Compute's registry failed, in the registry's own words when it says
// it cannot serve (503), such as a storage credential that expired while the control plane was away:
// containerd asks with HEAD first, whose answer has no body, so the reason is asked for once more.
func computeRegistryRefusal(ctx context.Context, registry func() string, credential *v1.RegistryCredential,
	pulled error) error {
	address, err := computeRegistryAddress(registry)
	if err != nil {
		return pulled
	}
	ctx, cancel := context.WithTimeout(ctx, refusalTimeout)
	defer cancel()
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://"+address+"/v2/", nil)
	if err != nil {
		return pulled
	}
	if credential != nil && credential.Host == ComputeRegistry {
		request.SetBasicAuth(credential.Username, credential.Password)
	}
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		return pulled
	}
	defer func() { _ = response.Body.Close() }()
	if response.StatusCode != http.StatusServiceUnavailable {
		return pulled
	}
	var answer struct {
		Errors []struct {
			Message string `json:"message"`
		} `json:"errors"`
	}
	if err := json.NewDecoder(io.LimitReader(response.Body, 64<<10)).Decode(&answer); err != nil ||
		len(answer.Errors) == 0 || answer.Errors[0].Message == "" {
		return pulled
	}
	return fmt.Errorf("the Compute's registry cannot send images: %s (%w)", answer.Errors[0].Message, pulled)
}
