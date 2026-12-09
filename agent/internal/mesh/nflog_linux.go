package mesh

import (
	"context"
	"log/slog"
	"time"

	"github.com/florianl/go-nflog/v2"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

// ReadProbes reads the outside probe's datagrams the firewall logs to NFLOG group 5182 until ctx ends, and hands each
// nonce to deliver (Service.Probe, which keeps only those the control plane announced). netns is a network
// namespace's file descriptor, 0 for the Agent's own.
func ReadProbes(ctx context.Context, netns int, deliver func(v1.ProbeReceipt)) error {
	reader, err := nflog.Open(&nflog.Config{Group: ProbeGroup, Copymode: nflog.CopyPacket, Bufsize: 128, NetNS: netns})
	if err != nil {
		return err
	}
	defer reader.Close()
	hook := func(attribute nflog.Attribute) int {
		if attribute.Payload == nil {
			return 0
		}
		nonce, ok := ProbeNonce(*attribute.Payload)
		if !ok {
			return 0
		}
		deliver(v1.ProbeReceipt{Nonce: nonce, ReceivedAt: time.Now().UTC().Truncate(time.Second)})
		return 0
	}
	failed := func(err error) int {
		if ctx.Err() != nil {
			return 1
		}
		slog.Warn("reading the outside probe's datagrams", "error", err)
		return 0
	}
	if err := reader.RegisterWithErrorFunc(ctx, hook, failed); err != nil {
		return err
	}
	<-ctx.Done()
	return nil
}
