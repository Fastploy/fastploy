//go:build !linux

package volumes

import (
	"context"
	"errors"

	"github.com/fastploy/fastploy/agent/internal/hostpolicy"
)

// errLinuxOnly: a Server runs Linux; other systems only build the Agent for its tests.
var errLinuxOnly = errors.New("the volume filesystem is on Linux only")

type systemHost struct{ hostpolicy.Host }

// SystemHost is the running Server, which is always Linux.
func SystemHost() Host { return systemHost{hostpolicy.SystemHost()} }

func (systemHost) Filesystem(string) (Space, error) { return Space{}, errLinuxOnly }

func (systemHost) Extend(string, int64) error { return errLinuxOnly }

func (systemHost) Hold(string, string, int64) error { return errLinuxOnly }

func (systemHost) Settle(string, string) error { return errLinuxOnly }

func (systemHost) DeviceNumber(string) (string, error) { return "", errLinuxOnly }

func (systemHost) AllocatedBytes(string) (int64, error) { return 0, errLinuxOnly }

func (systemHost) DisableDiscard(string) error { return errLinuxOnly }

func (systemHost) ForgetLoop(string) error { return errLinuxOnly }

func (systemHost) Preallocate(string, int64) error { return errLinuxOnly }

func (systemHost) Rename(string, string) error { return errLinuxOnly }

func (systemHost) SetImmutable(string, bool) error { return errLinuxOnly }

func (systemHost) WatchMounts(context.Context, func()) error { return errLinuxOnly }
