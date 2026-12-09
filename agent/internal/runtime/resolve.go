package runtime

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"net/http"
	"time"

	"github.com/containerd/containerd/v2/core/remotes/docker"
	remoteerrors "github.com/containerd/containerd/v2/core/remotes/errors"
	"github.com/containerd/errdefs"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

const (
	// resolvePath is POST agent:80/v1/runtime/images/resolve, under the streams' prefix.
	resolvePath = "images/resolve"
	// maxResolveRequest bounds the request: an image name and one sealed credential.
	maxResolveRequest = 64 << 10
	// resolveWait bounds how long the registry may take to name the digest.
	resolveWait = 30 * time.Second
)

// ImageResolver names the digest an image's tag names now, as a pull from this Server would read it from its
// registry, with the credential that pulls it.
type ImageResolver interface {
	Resolve(ctx context.Context, image string, credential *v1.RegistryCredential) (string, error)
}

// Resolve reads the image's manifest digest from its registry, as Pull's resolver does, without pulling it: the
// top-level digest, an index for a multi-architecture image, so every Server pulls the same one.
func (c *Containerd) Resolve(ctx context.Context, image string, credential *v1.RegistryCredential) (string, error) {
	_, descriptor, err := resolver(credential, c.Registry).Resolve(ctx, image)
	if err != nil {
		return "", err
	}
	return descriptor.Digest.String(), nil
}

// resolveImage serves POST images/resolve (v1.ImageResolve): the control plane asks when it cannot reach an image's
// registry itself, such as one on the customer's private network that this Server reaches. The answer is the digest
// or why there is none; the Compute's own registry is never resolved here, as it holds every App's builds.
func (s *Streams) resolveImage(response http.ResponseWriter, request *http.Request) {
	if request.Method != http.MethodPost {
		response.Header().Set("Allow", http.MethodPost)
		http.Error(response, "Only POST is served here.", http.StatusMethodNotAllowed)
		return
	}
	if s.Images == nil || s.Open == nil {
		http.Error(response, "This Server does not resolve images.", http.StatusNotFound)
		return
	}
	body, err := io.ReadAll(io.LimitReader(request.Body, maxResolveRequest+1))
	var ask v1.ImageResolve
	if err == nil && len(body) > maxResolveRequest {
		err = errors.New("the request is too large")
	}
	if err == nil {
		err = v1.Decode(body, &ask)
	}
	if err != nil {
		http.Error(response, "The request is not an image to resolve: "+err.Error(), http.StatusBadRequest)
		return
	}
	if onComputeRegistry(ask.Image) {
		http.Error(response, "The Compute's own registry is not resolved here.", http.StatusForbidden)
		return
	}
	credential, err := s.openCredential(ask.Registry)
	if err != nil {
		http.Error(response, err.Error(), http.StatusBadRequest)
		return
	}
	ctx, cancel := context.WithTimeout(request.Context(), resolveWait)
	defer cancel()
	digest, err := s.Images.Resolve(ctx, ask.Image, credential)
	writeJSON(response, resolved(digest, err))
}

// openCredential opens the sealed registry credential, if there is one; it lives in memory for this request only.
func (s *Streams) openCredential(sealed *string) (*v1.RegistryCredential, error) {
	if sealed == nil {
		return nil, nil
	}
	data, err := base64.StdEncoding.DecodeString(*sealed)
	if err == nil {
		data, err = s.Open(data)
	}
	var credential v1.RegistryCredential
	if err == nil {
		err = v1.Decode(data, &credential)
	}
	if err != nil {
		return nil, fmt.Errorf("the registry credential cannot be opened: %w", err)
	}
	return &credential, nil
}

// resolved is the answer for a digest, or for the registry's refusal in the problem it names.
func resolved(digest string, err error) v1.ImageResolved {
	if err == nil {
		return v1.ImageResolved{Digest: &digest}
	}
	problem, words := imageProblem(err), err.Error()
	return v1.ImageResolved{Problem: &problem, Error: &words}
}

// imageProblem reads a registry's refusal: a missing image, a refused credential or repository, and anything else,
// from a timeout to an address this Server cannot reach, as unreachable.
func imageProblem(err error) v1.ImageProblem {
	var status remoteerrors.ErrUnexpectedStatus
	switch {
	case errdefs.IsNotFound(err):
		return v1.ImageNotFound
	case errors.Is(err, docker.ErrInvalidAuthorization):
		return v1.ImageUnauthorized
	case errors.As(err, &status) && status.StatusCode == http.StatusUnauthorized:
		return v1.ImageUnauthorized
	case errors.As(err, &status) && status.StatusCode == http.StatusForbidden:
		return v1.ImageForbidden
	}
	return v1.ImageUnreachable
}
