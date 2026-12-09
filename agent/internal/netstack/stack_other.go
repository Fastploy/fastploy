//go:build !linux

package netstack

import (
	"context"
	"errors"
	"net"
	"net/netip"
)

// The container network is Linux's: elsewhere the Agent only builds, for its tests.

func (s *Stack) Attach(context.Context, string, string, netip.Addr) (netip.Addr, error) {
	return netip.Addr{}, errors.ErrUnsupported
}

func (s *Stack) Ensure(netip.Prefix) error { return errors.ErrUnsupported }

func (s *Stack) Remove() error { return errors.ErrUnsupported }

func (s *Stack) Installed(netip.Prefix) (bool, error) { return false, errors.ErrUnsupported }

func freebind() net.ListenConfig { return net.ListenConfig{} }
