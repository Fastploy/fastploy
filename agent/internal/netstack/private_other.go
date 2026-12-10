//go:build !linux

package netstack

import (
	"context"
	"errors"
	"net/netip"
)

func LoadRuleset(string) func(context.Context, string) error {
	return func(context.Context, string) error { return errors.ErrUnsupported }
}

func ListTables(string) func(context.Context) (string, error) {
	return func(context.Context) (string, error) { return "", errors.ErrUnsupported }
}

func ForgetUDP(string) func([]netip.Addr) error {
	return func([]netip.Addr) error { return errors.ErrUnsupported }
}
