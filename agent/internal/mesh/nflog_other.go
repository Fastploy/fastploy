//go:build !linux

package mesh

import (
	"context"
	"errors"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

// ReadProbes needs Linux's NFLOG.
func ReadProbes(context.Context, int, func(v1.ProbeReceipt)) error {
	return errors.New("the outside probe is read from NFLOG, which only Linux has")
}
