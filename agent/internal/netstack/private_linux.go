package netstack

import (
	"context"
	"errors"
	"fmt"
	"net/netip"
	"os"
	"os/exec"
	"slices"
	"strings"

	"github.com/mdlayher/netlink"
	"github.com/ti-mo/conntrack"
	"github.com/ti-mo/netfilter"
	"golang.org/x/sys/unix"
)

// LoadRuleset loads a ruleset with `nft -f -` in the network namespace at namespace, the Agent's own when empty.
func LoadRuleset(namespace string) func(context.Context, string) error {
	return func(ctx context.Context, ruleset string) error {
		name, args := "nft", []string{"-f", "-"}
		if namespace != "" {
			name, args = "nsenter", append([]string{"--net=" + namespace, "nft"}, args...)
		}
		command := exec.CommandContext(ctx, name, args...)
		command.Stdin = strings.NewReader(ruleset)
		if output, err := command.CombinedOutput(); err != nil {
			return fmt.Errorf("nft: %w: %s", err, strings.TrimSpace(string(output)))
		}
		return nil
	}
}

// ForgetUDP deletes, in the network namespace at namespace (the Agent's own when empty), the UDP flows connection
// tracking keeps translated to a gone endpoint, through a private address or a public port. Without it, a client that
// keeps sending from one port keeps reaching the gone endpoint; TCP flows are left to end on their own. A flow to the
// endpoint's own address was not translated and stays.
func ForgetUDP(namespace string) func([]netip.Addr) error {
	return func(gone []netip.Addr) error {
		config := &netlink.Config{}
		if namespace != "" {
			handle, err := os.Open(namespace)
			if err != nil {
				return err
			}
			defer func() { _ = handle.Close() }()
			config.NetNS = int(handle.Fd())
		}
		connection, err := conntrack.Dial(config)
		if err != nil {
			return err
		}
		defer func() { _ = connection.Close() }()
		flows, err := connection.DumpFilter(conntrack.NewFilter().Family(netfilter.ProtoIPv4), nil)
		if err != nil {
			return err
		}
		var failures []error
		for _, flow := range flows {
			if flow.TupleOrig.Proto.Protocol != unix.IPPROTO_UDP {
				continue
			}
			source := flow.TupleReply.IP.SourceAddress
			if source != flow.TupleOrig.IP.DestinationAddress && slices.Contains(gone, source) {
				failures = append(failures, connection.Delete(flow))
			}
		}
		return errors.Join(failures...)
	}
}
