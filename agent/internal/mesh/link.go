package mesh

import (
	"context"
	"fmt"
	"net/netip"
	"slices"
	"strings"
)

// IPLink is Link through iproute2: Run runs `ip` with its arguments (in a network namespace, for the tests).
type IPLink struct {
	Run func(ctx context.Context, name string, args ...string) ([]byte, error)
}

// Ensure creates a WireGuard link if there is none, keeps address as its only IPv4 address (none is set while it is
// invalid, before the first document), and sets its MTU and brings it up. An address already in place is kept, so a
// revision never takes the mesh's own address away even for a moment.
func (l IPLink) Ensure(ctx context.Context, name string, address netip.Prefix, mtu int) error {
	if _, err := l.Run(ctx, "ip", "link", "show", "dev", name); err != nil {
		if _, err := l.Run(ctx, "ip", "link", "add", "dev", name, "type", "wireguard"); err != nil {
			return err
		}
	}
	if address.IsValid() {
		output, err := l.Run(ctx, "ip", "-4", "-o", "address", "show", "dev", name)
		if err != nil {
			return err
		}
		current := addressesIn(string(output))
		found := false
		for _, existing := range current {
			if existing == address {
				found = true
				continue
			}
			if _, err := l.Run(ctx, "ip", "address", "del", existing.String(), "dev", name); err != nil {
				return err
			}
		}
		if !found {
			if _, err := l.Run(ctx, "ip", "address", "add", address.String(), "dev", name); err != nil {
				return err
			}
		}
	}
	_, err := l.Run(ctx, "ip", "link", "set", "dev", name, "mtu", fmt.Sprint(mtu), "up")
	return err
}

// Routes adds each route missing from the link and deletes the static routes on it no longer wanted. The kernel's
// route for the link's own network is not static, so it is never touched.
func (l IPLink) Routes(ctx context.Context, name string, routes []netip.Prefix) error {
	output, err := l.Run(ctx, "ip", "-4", "-o", "route", "show", "dev", name, "proto", "static")
	if err != nil {
		return err
	}
	current := routesIn(string(output))
	for _, route := range routes {
		if !slices.Contains(current, route) {
			if _, err := l.Run(ctx, "ip", "route", "replace", route.String(), "dev", name, "proto", "static"); err != nil {
				return err
			}
		}
	}
	for _, route := range current {
		if !slices.Contains(routes, route) {
			if _, err := l.Run(ctx, "ip", "route", "del", route.String(), "dev", name, "proto", "static"); err != nil {
				return err
			}
		}
	}
	return nil
}

// routesIn reads `ip -4 -o route show dev <link>`: one route per line, its destination first.
func routesIn(output string) []netip.Prefix {
	out := []netip.Prefix{}
	for line := range strings.SplitSeq(output, "\n") {
		fields := strings.Fields(line)
		if len(fields) == 0 {
			continue
		}
		if prefix, err := netip.ParsePrefix(fields[0]); err == nil {
			out = append(out, prefix)
		} else if address, err := netip.ParseAddr(fields[0]); err == nil {
			out = append(out, netip.PrefixFrom(address, address.BitLen()))
		}
	}
	return out
}

// Remove deletes the link; a link that is already gone is not an error.
func (l IPLink) Remove(ctx context.Context, name string) error {
	if _, err := l.Run(ctx, "ip", "link", "show", "dev", name); err != nil {
		return nil
	}
	_, err := l.Run(ctx, "ip", "link", "delete", "dev", name)
	return err
}

// addressesIn reads `ip -4 -o address show`: one line per address, `<index>: <name> inet <prefix> ...`.
func addressesIn(output string) []netip.Prefix {
	out := []netip.Prefix{}
	for line := range strings.SplitSeq(output, "\n") {
		fields := strings.Fields(line)
		for index, field := range fields {
			if field == "inet" && index+1 < len(fields) {
				if prefix, err := netip.ParsePrefix(fields[index+1]); err == nil {
					out = append(out, prefix)
				}
			}
		}
	}
	return out
}
