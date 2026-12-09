// Package hostpolicy applies the lockdown profile and firewall rules Fastploy asks for. The control plane
// sends typed desired state, never commands; every file and command below is fixed in this package.
package hostpolicy

import (
	"errors"
	"fmt"
	"net/netip"
	"regexp"
)

const (
	LockdownOff      = "OFF"
	LockdownStandard = "STANDARD"
	LockdownStrict   = "STRICT"
)

// Desired is the security state Fastploy wants on this Server. Revision changes with any part of it.
type Desired struct {
	Revision string `json:"revision"`
	Lockdown string `json:"lockdown"`
	// TrustedInterfaces carry the private network; all traffic on them is allowed.
	TrustedInterfaces []string `json:"trustedInterfaces"`
	// Rules open ports to the internet, beyond the fixed baseline the firewall always allows.
	Rules []Rule `json:"rules"`
	// AutomaticUpdates turns unattended security updates on or off; nil leaves them as they are.
	AutomaticUpdates *bool `json:"automaticUpdates"`
	// Blocking drops visitors by address or country; nil from a control plane that blocks nothing.
	Blocking *Blocking `json:"blocking"`
}

type Rule struct {
	Protocol  string `json:"protocol"`
	PortStart int    `json:"portStart"`
	PortEnd   int    `json:"portEnd"`
	// Source is an address or CIDR range; empty allows every address.
	Source string `json:"source"`
}

// Result says which revision was applied and what could not be.
type Result struct {
	Revision string `json:"revision"`
	Error    string `json:"error,omitempty"`
	// SSHPasswordKept is true when no account has an SSH key, so turning off password sign-in would lock
	// everyone out of SSH.
	SSHPasswordKept bool `json:"sshPasswordKept"`
}

var interfaceName = regexp.MustCompile(`^[A-Za-z0-9_.:-]{1,15}$`)

// maxRules bounds a firewall a single nft transaction still loads quickly. It covers the most Fastploy sends:
// 200 firewall rules, an App public port on each of the 2,768 ports of its range and the public database ports.
const maxRules = 4096

// Validate refuses anything this package would not render safely, before any change is made.
func (d Desired) Validate() error {
	if d.Revision == "" || len(d.Revision) > 128 {
		return errors.New("revision is missing")
	}
	if d.Lockdown != LockdownOff && d.Lockdown != LockdownStandard && d.Lockdown != LockdownStrict {
		return fmt.Errorf("unknown lockdown %q", d.Lockdown)
	}
	for _, name := range d.TrustedInterfaces {
		if !interfaceName.MatchString(name) {
			return fmt.Errorf("invalid interface %q", name)
		}
	}
	if len(d.Rules) > maxRules {
		return fmt.Errorf("%d firewall rules is more than %d", len(d.Rules), maxRules)
	}
	for _, rule := range d.Rules {
		if err := rule.validate(); err != nil {
			return err
		}
	}
	return d.Blocking.validate()
}

func (r Rule) validate() error {
	if r.Protocol != "tcp" && r.Protocol != "udp" {
		return fmt.Errorf("unknown protocol %q", r.Protocol)
	}
	if r.PortStart < 1 || r.PortEnd > 65535 || r.PortStart > r.PortEnd {
		return fmt.Errorf("invalid port range %d-%d", r.PortStart, r.PortEnd)
	}
	if r.Source == "" {
		return nil
	}
	if _, err := parseSource(r.Source); err != nil {
		return fmt.Errorf("invalid source %q", r.Source)
	}
	return nil
}

func parseSource(source string) (netip.Prefix, error) {
	if prefix, err := netip.ParsePrefix(source); err == nil {
		return prefix.Masked(), nil
	}
	address, err := netip.ParseAddr(source)
	if err != nil {
		return netip.Prefix{}, err
	}
	return netip.PrefixFrom(address, address.BitLen()), nil
}
