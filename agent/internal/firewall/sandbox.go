package firewall

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strconv"
	"time"

	"github.com/fastploy/fastploy/agent/internal/hostpolicy"
)

// The Agent's transient modes that change the table: the session's Agent runs in a sandbox that cannot change the
// firewall, so it starts them outside it, as it does --apply-security. FenceMode fences the table; NetworkMode sets
// the mesh document's container subnet and forwarding, read as JSON on its standard input.
const (
	FenceMode   = "--fence"
	NetworkMode = "--mesh-network"
)

// FenceOutsideSandbox runs this binary's FenceMode as a transient systemd unit and waits for it.
func FenceOutsideSandbox(ctx context.Context) error {
	return outsideSandbox(ctx, "fastploy-firewall-fence-", FenceMode, nil)
}

// NetworkOutsideSandbox runs this binary's NetworkMode with network as a transient systemd unit and waits for it.
func NetworkOutsideSandbox(ctx context.Context, network Network) error {
	encoded, err := json.Marshal(network)
	if err != nil {
		return err
	}
	return outsideSandbox(ctx, "fastploy-firewall-network-", NetworkMode, encoded)
}

// SetNetworkFrom is NetworkMode: the network read from input.
func SetNetworkFrom(ctx context.Context, host hostpolicy.Host, input io.Reader) error {
	var network Network
	decoder := json.NewDecoder(io.LimitReader(input, 1<<20))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&network); err != nil {
		return fmt.Errorf("the network is not valid JSON: %w", err)
	}
	return SetNetwork(ctx, host, network)
}

func outsideSandbox(ctx context.Context, prefix, mode string, input []byte) error {
	self, err := os.Executable()
	if err != nil {
		return err
	}
	unit := prefix + strconv.FormatInt(time.Now().UnixNano(), 36)
	command := exec.CommandContext(ctx, "systemd-run", "--wait", "--pipe", "--quiet", "--collect",
		"--unit", unit, "--property", "RuntimeMaxSec=120", self, mode)
	command.Stdin = bytes.NewReader(input)
	var stderr bytes.Buffer
	command.Stderr = &stderr
	if err := command.Run(); err != nil {
		return fmt.Errorf("%w: %s", err, bytes.TrimSpace(stderr.Bytes()))
	}
	return nil
}
