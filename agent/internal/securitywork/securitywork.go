// Package securitywork runs protocol 1's security work on a Server: the security report, the
// lockdown and firewall, SSH key removals, and system updates. Each step runs outside the Agent's sandbox as a transient
// systemd unit (host.go).
package securitywork

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"time"

	"github.com/fastploy/fastploy/agent/internal/hostpolicy"
	"github.com/fastploy/fastploy/agent/internal/identity"
	"github.com/fastploy/fastploy/agent/internal/keyremoval"
	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	"github.com/fastploy/fastploy/agent/internal/work"
)

const (
	reportPath = "/v1/reports/security"
	// maxCountryRangesBytes bounds the blocked countries' ranges: Fastploy caps them at 150,000, about 12 MiB of JSON.
	maxCountryRangesBytes = 32 << 20
	countryRangesTimeout  = 2 * time.Minute
)

// Host is how the work reaches the Server; tests replace it. SystemHost is the real one.
type Host struct {
	CollectReport func(context.Context) ([]byte, error)
	Apply         func(context.Context, hostpolicy.Desired) (hostpolicy.Result, error)
	RemoveKey     func(context.Context, keyremoval.Request) (keyremoval.Result, error)
	RunUpdate     func(context.Context, string) (string, error)
	PrepareBoot   func(ctx context.Context, kernel, fallback string) error
}

// ControlPlane is what the security work asks of the control plane: signed requests (Client).
type ControlPlane interface {
	SendSecurityReport(ctx context.Context, report []byte) error
	CountryRanges(ctx context.Context, hash string) (v1.CountryRanges, error)
}

// Executors runs the security kinds.
type Executors struct {
	Host         Host
	ControlPlane ControlPlane
	// countryRanges is the last fetched artifact, kept while its hash stays the desired one.
	countryRanges v1.CountryRanges
}

// Capabilities are what these executors let the Agent name in its hello.
var Capabilities = []v1.Capability{
	v1.CapabilityKernelChoice,
	v1.CapabilitySecurityBlocking,
	v1.CapabilitySecurityCountryRanges,
	v1.CapabilitySecurityKeyRemoval,
	v1.CapabilitySecurityReport,
}

// Map is the executor of each security kind, for work.Config.
func (e *Executors) Map() map[v1.Kind]work.Executor {
	return map[v1.Kind]work.Executor{
		v1.KindSecurityDesired:    e.desired,
		v1.KindSecurityKeyRemoval: e.keyRemoval,
		v1.KindSecurityOperation:  e.operation,
		v1.KindSecurityReport: func(ctx context.Context, _ v1.Work, _ any) work.Outcome {
			if err := e.SendReport(ctx); err != nil {
				return work.Failed(err)
			}
			return work.Outcome{State: v1.ResultSucceeded}
		},
	}
}

// SendReport collects a security report and sends it (POST /v1/reports/security). The Agent sends one at start,
// every 6 hours, and whenever the control plane asks with security.report work.
func (e *Executors) SendReport(ctx context.Context) error {
	collected, err := e.Host.CollectReport(ctx)
	if err != nil {
		return fmt.Errorf("the security report could not be collected: %w", err)
	}
	report, err := ProtocolReport(collected)
	if err != nil {
		return err
	}
	return e.ControlPlane.SendSecurityReport(ctx, report)
}

// ProtocolReport is the collected report as protocol 1's (report.security.json): the same schema 1, with every field
// sent, blockedDrops {} when nothing was dropped. A report that is not that is refused here rather than sent.
func ProtocolReport(collected []byte) ([]byte, error) {
	var report v1.SecurityReport
	if err := json.Unmarshal(collected, &report); err != nil {
		return nil, fmt.Errorf("the security report is not valid JSON: %w", err)
	}
	if report.Firewall.BlockedDrops == nil {
		report.Firewall.BlockedDrops = map[string]int64{}
	}
	encoded, err := v1.Encode(report)
	if err != nil {
		return nil, err
	}
	if err := v1.Decode(encoded, new(v1.SecurityReport)); err != nil {
		return nil, fmt.Errorf("the security report is not protocol 1's: %w", err)
	}
	return encoded, nil
}

// desired applies the lockdown and firewall. A revision that failed on the Server is still answered, FAILED with the
// reason and whether password sign-in was kept: applying it again would fail again, and the error stays on the
// Security tab until the state changes or someone chooses Re-apply.
func (e *Executors) desired(ctx context.Context, item v1.Work, payload any) work.Outcome {
	document := payload.(*v1.SecurityDesired)
	desired := hostpolicy.Desired{
		Revision:          *item.Revision,
		Lockdown:          document.Lockdown,
		TrustedInterfaces: document.TrustedInterfaces,
		AutomaticUpdates:  document.AutomaticUpdates,
	}
	for _, rule := range document.Rules {
		desired.Rules = append(desired.Rules, hostpolicy.Rule(rule))
	}
	if document.Blocking != nil {
		blocking := hostpolicy.Blocking{Addresses: document.Blocking.Addresses, Countries: document.Blocking.Countries,
			CountryRangesHash: document.Blocking.CountryRangesHash, Exempt: document.Blocking.Exempt}
		if err := e.fillCountryRanges(ctx, &blocking); err != nil {
			return work.Failed(fmt.Errorf("the blocked countries' address ranges could not be fetched: %w", err))
		}
		desired.Blocking = &blocking
	}
	result, err := e.Host.Apply(ctx, desired)
	if err != nil {
		return work.Failed(err)
	}
	outcome := work.Outcome{State: v1.ResultSucceeded, Data: v1.SecurityDesiredResult{SSHPasswordKept: result.SSHPasswordKept}}
	if result.Error != "" {
		outcome.State, outcome.Error = v1.ResultFailed, result.Error
	}
	return outcome
}

// fillCountryRanges fetches the blocked countries' ranges once per hash, as an artifact.
func (e *Executors) fillCountryRanges(ctx context.Context, blocking *hostpolicy.Blocking) error {
	if len(blocking.Countries) == 0 {
		return nil
	}
	if e.countryRanges.Hash != blocking.CountryRangesHash {
		ctx, cancel := context.WithTimeout(ctx, countryRangesTimeout)
		defer cancel()
		fetched, err := e.ControlPlane.CountryRanges(ctx, blocking.CountryRangesHash)
		if err != nil {
			return err
		}
		if fetched.Hash != blocking.CountryRangesHash {
			return errors.New("the control plane answered other country ranges than the ones asked for")
		}
		e.countryRanges = fetched
	}
	blocking.CountryRanges = e.countryRanges.Ranges
	return nil
}

func (e *Executors) keyRemoval(ctx context.Context, item v1.Work, payload any) work.Outcome {
	removal := payload.(*v1.SecurityKeyRemoval)
	result, err := e.Host.RemoveKey(ctx, keyremoval.Request{ID: item.ID, Account: removal.Account,
		Fingerprint: removal.Fingerprint})
	if err != nil {
		return work.Failed(err)
	}
	outcome := work.Outcome{State: v1.ResultSucceeded, Data: v1.SecurityKeyRemovalResult{Removed: result.Removed}}
	if result.State != v1.ResultSucceeded {
		outcome.State, outcome.Error = v1.ResultFailed, result.Error
		if outcome.Error == "" {
			outcome.Error = "The key could not be removed."
		}
	}
	return outcome
}

// operation installs updates, or makes a checked kernel the one every boot uses. Restarts are reboot work.
func (e *Executors) operation(ctx context.Context, _ v1.Work, payload any) work.Outcome {
	operation := payload.(*v1.SecurityOperation)
	if operation.Action == "SET_BOOT_KERNEL" {
		if operation.Kernel == nil {
			return work.Failed(errors.New("SET_BOOT_KERNEL names no kernel"))
		}
		if err := e.Host.PrepareBoot(ctx, *operation.Kernel, *operation.Kernel); err != nil {
			return work.Failed(err)
		}
		return work.Outcome{State: v1.ResultSucceeded}
	}
	output, err := e.Host.RunUpdate(ctx, operation.Action)
	outcome := work.Outcome{State: v1.ResultSucceeded, Output: output}
	if err != nil {
		outcome.State, outcome.Error = v1.ResultFailed, err.Error()
	}
	return outcome
}

// Client is the ControlPlane of a real Agent: signed requests to agents.<platform domain>.
type Client struct {
	Client   *identity.Client
	Identity *identity.Identity
	ServerID string
}

func (c Client) SendSecurityReport(ctx context.Context, report []byte) error {
	_, err := c.Client.SignedPost(ctx, c.Identity, c.ServerID, reportPath, report)
	return err
}

// CountryRanges downloads GET /v1/artifacts/country-ranges.<hash>, which the control plane serves only while hash is
// the one in the Server's desired state.
func (c Client) CountryRanges(ctx context.Context, hash string) (v1.CountryRanges, error) {
	answer, err := c.Client.SignedDownload(ctx, c.Identity, c.ServerID, "/v1/artifacts/"+v1.CountryRangesArtifact(hash),
		maxCountryRangesBytes)
	var refused *identity.RefusedError
	if errors.As(err, &refused) && refused.Status == http.StatusNotFound {
		return v1.CountryRanges{}, errors.New("the control plane no longer has these country ranges; the desired state changed")
	}
	if err != nil {
		return v1.CountryRanges{}, err
	}
	var ranges v1.CountryRanges
	if err := v1.Decode(answer, &ranges); err != nil {
		return v1.CountryRanges{}, fmt.Errorf("the country ranges: %w", err)
	}
	return ranges, nil
}
