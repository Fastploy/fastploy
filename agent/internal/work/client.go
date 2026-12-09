package work

import (
	"context"
	"errors"
	"fmt"
	"net/http"

	"github.com/fastploy/fastploy/agent/internal/identity"
	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

const (
	workPath    = "/v1/work"
	resultsPath = "/v1/results"
	// maxWorkListBytes bounds GET /v1/work: up to 1,000 items, of which a security.desired document is the largest.
	maxWorkListBytes = 16 << 20
)

// ControlPlaneClient is the ControlPlane of a real Agent: signed requests over HTTPS to agents.<platform domain>.
type ControlPlaneClient struct {
	Client   *identity.Client
	Identity *identity.Identity
	ServerID string
}

// PendingWork is GET /v1/work: every item the control plane has no final result for.
func (c ControlPlaneClient) PendingWork(ctx context.Context) ([]v1.Work, error) {
	answer, err := c.Client.SignedGet(ctx, c.Identity, c.ServerID, workPath, maxWorkListBytes)
	if err != nil {
		return nil, err
	}
	var list v1.WorkList
	if err := v1.Decode(answer, &list); err != nil {
		return nil, fmt.Errorf("the work list: %w", err)
	}
	return list.Work, nil
}

// SendResult is POST /v1/results. A 404 says the control plane does not know the item.
func (c ControlPlaneClient) SendResult(ctx context.Context, result v1.Result) error {
	body, err := v1.Encode(result)
	if err != nil {
		return err
	}
	_, err = c.Client.SignedPost(ctx, c.Identity, c.ServerID, resultsPath, body)
	var refused *identity.RefusedError
	if !errors.As(err, &refused) {
		return err
	}
	switch refused.Status {
	case http.StatusNotFound:
		return ErrUnknownWork
	case http.StatusBadRequest, http.StatusRequestEntityTooLarge:
		return fmt.Errorf("%w: %v", ErrResultRefused, err)
	}
	return err
}
