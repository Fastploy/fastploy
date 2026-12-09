//go:build !linux

package runtime

import (
	"context"
	"errors"
	"net"
)

// DialInNetns needs Linux's network namespaces.
func DialInNetns(context.Context, int, string) (net.Conn, error) {
	return nil, errors.New("network namespaces need Linux")
}
