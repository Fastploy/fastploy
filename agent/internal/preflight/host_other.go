//go:build !linux

package preflight

import (
	"context"
	"errors"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

// errLinuxOnly: a Server runs Linux; other systems only build the Agent for its tests.
var errLinuxOnly = errors.New("the preflight runs on Linux only")

type systemHost struct{}

// SystemHost is the running Server, which is always Linux.
func SystemHost() Host { return systemHost{} }

func (systemHost) Facts(context.Context) (v1.Facts, error) { return v1.Facts{}, errLinuxOnly }

func (systemHost) Run(context.Context, string, ...string) ([]byte, error) { return nil, errLinuxOnly }

func (systemHost) Exists(string) bool { return false }

func (systemHost) ReadFile(string) ([]byte, error) { return nil, errLinuxOnly }

func (systemHost) DeviceNumber(string) (string, error) { return "", errLinuxOnly }

func (systemHost) Filesystem(string) (Filesystem, error) { return Filesystem{}, errLinuxOnly }

func (systemHost) FsyncRoot(context.Context, string) (Latency, error) { return Latency{}, errLinuxOnly }

func (systemHost) FsyncVolume(context.Context, string) (Latency, error) {
	return Latency{}, errLinuxOnly
}
