package proxy

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/netip"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	"github.com/fastploy/fastploy/agent/internal/statefile"
)

// Desired is the proxy document the Agent accepted: the control plane's revision and payload, the keys still
// sealed. It is kept 0600 and rendered again whenever the proxy needs it, such as after a reboot cleared /run.
type Desired struct {
	Revision string         `json:"revision"`
	Config   v1.ProxyConfig `json:"config"`
}

// LoadDesired reads the kept document, or nil before the first one.
func LoadDesired(path string) (*Desired, error) {
	data, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var desired Desired
	if err := json.Unmarshal(data, &desired); err != nil {
		return nil, statefile.Damaged(path, err)
	}
	return &desired, nil
}

// Validate refuses a document fastploy-proxy could not serve as written.
func Validate(config v1.ProxyConfig) error {
	ids := map[string]bool{}
	for _, certificate := range config.Certificates {
		if certificate.ID == "" || ids[certificate.ID] {
			return fmt.Errorf("certificate %q is empty or appears twice", certificate.ID)
		}
		ids[certificate.ID] = true
		if !strings.Contains(certificate.Chain, "-----BEGIN CERTIFICATE-----") {
			return fmt.Errorf("certificate %q has no PEM chain", certificate.ID)
		}
	}
	if config.DefaultCertificate != nil && !ids[*config.DefaultCertificate] {
		return fmt.Errorf("the default certificate %q is not in the document", *config.DefaultCertificate)
	}
	for _, value := range append(append([]string{}, config.CloudflareRanges...), config.Blocking.Addresses...) {
		if _, err := parsePrefix(value); err != nil {
			return fmt.Errorf("%q is not an address or range", value)
		}
	}
	for _, route := range config.Routes {
		if err := validateProtection(route.Protection); err != nil {
			return fmt.Errorf("route %q: %w", route.ID, err)
		}
	}
	if config.DrainSeconds < 1 {
		return errors.New("the drain window must be at least a second")
	}
	for _, route := range config.TCPRoutes {
		if route.Protocol != "tls" && route.Protocol != "mysql" {
			return fmt.Errorf("the TCP route %q has the unknown protocol %q", route.ID, route.Protocol)
		}
	}
	return nil
}

// validateProtection refuses a protection the proxy could not apply, which would otherwise leave the App open.
func validateProtection(protection *v1.ProxyProtection) error {
	if protection == nil {
		return nil
	}
	switch protection.Kind {
	case "password":
		return nil
	case "team":
		if protection.VerifyURL == nil || *protection.VerifyURL == "" || protection.Cookie == nil || *protection.Cookie == "" {
			return errors.New("team login needs a verify address and a cookie")
		}
		return nil
	}
	return fmt.Errorf("unknown protection %q", protection.Kind)
}

func parsePrefix(value string) (netip.Prefix, error) {
	if strings.Contains(value, "/") {
		return netip.ParsePrefix(value)
	}
	addr, err := netip.ParseAddr(value)
	if err != nil {
		return netip.Prefix{}, err
	}
	return netip.PrefixFrom(addr, addr.BitLen()), nil
}

type opener func(sealed []byte) ([]byte, error)

// file is a certificate file the proxy reads.
type file struct {
	path    string
	content []byte
}

// render is fastploy-proxy's own document for the desired one (proxy/internal/config), and the certificate files it
// names, the keys opened.
func render(desired Desired, certificates string, open opener) ([]byte, []file, error) {
	config := desired.Config
	files := make([]file, 0, 2*len(config.Certificates))
	documentCertificates := make([]map[string]string, 0, len(config.Certificates))
	for _, certificate := range config.Certificates {
		sealed, err := base64.StdEncoding.DecodeString(certificate.SealedKey)
		if err != nil {
			return nil, nil, fmt.Errorf("certificate %q: the sealed key is not base64: %w", certificate.ID, err)
		}
		key, err := open(sealed)
		if err != nil {
			return nil, nil, fmt.Errorf("certificate %q: %w", certificate.ID, err)
		}
		base := certificateBase(certificates, certificate.ID)
		files = append(files, file{base + ".crt", []byte(certificate.Chain)}, file{base + ".key", key})
		documentCertificates = append(documentCertificates,
			map[string]string{"id": certificate.ID, "certFile": base + ".crt", "keyFile": base + ".key"})
	}

	document := map[string]any{
		"revision":       desired.Revision,
		"trustedProxies": map[string]any{"cloudflare": nonNil(config.CloudflareRanges)},
		"certificates":   documentCertificates,
		"blocking": map[string]any{
			"countries": nonNil(config.Blocking.Countries),
			"addresses": nonNil(config.Blocking.Addresses),
		},
		"drainTimeout": seconds(config.DrainSeconds),
		"routes":       routes(config.Routes),
		"tcpRoutes":    tcpRoutes(config.TCPRoutes),
	}
	if config.DefaultCertificate != nil {
		document["defaultCertificate"] = *config.DefaultCertificate
	}
	data, err := json.Marshal(document)
	return data, files, err
}

// certificateBase is where a certificate's files go, without their extension: named by a hash of its ID, so no ID can
// name a path outside the directory.
func certificateBase(certificates, id string) string {
	sum := sha256.Sum256([]byte(id))
	return filepath.Join(certificates, hex.EncodeToString(sum[:12]))
}

func routes(entries []v1.ProxyRoute) []map[string]any {
	result := make([]map[string]any, 0, len(entries))
	for _, route := range entries {
		check := map[string]any{
			"interval": seconds(route.HealthCheck.IntervalSeconds),
			"timeout":  seconds(route.HealthCheck.TimeoutSeconds),
		}
		if route.HealthCheck.Path != nil {
			check["path"] = *route.HealthCheck.Path
		}
		if route.HealthCheck.Port != nil {
			check["port"] = *route.HealthCheck.Port
		}
		traffic := map[string]any{
			"allowedAddresses": nonNil(route.Traffic.AllowedAddresses),
			"securityHeaders":  route.Traffic.SecurityHeaders,
		}
		if limit := route.Traffic.Limit; limit != nil {
			rendered := map[string]any{"average": limit.Average, "period": seconds(limit.PeriodSeconds), "burst": limit.Burst}
			if limit.Concurrent != nil {
				rendered["concurrent"] = *limit.Concurrent
			}
			traffic["limit"] = rendered
		}
		rendered := map[string]any{
			"id":                route.ID,
			"appId":             route.App,
			"host":              route.Host,
			"pathPrefix":        route.PathPrefix,
			"throughCloudflare": route.ThroughCloudflare,
			"targets":           targets(route.Targets),
			"healthCheck":       check,
			"traffic":           traffic,
		}
		if route.Protection != nil {
			rendered["protection"] = protection(*route.Protection)
		}
		if route.Stopped {
			rendered["stopped"] = true
		}
		result = append(result, rendered)
	}
	return result
}

func protection(entry v1.ProxyProtection) map[string]any {
	logins := make([]map[string]string, 0, len(entry.Logins))
	for _, login := range entry.Logins {
		logins = append(logins, map[string]string{"username": login.Username, "passwordHash": login.PasswordHash})
	}
	rendered := map[string]any{"kind": entry.Kind, "logins": logins}
	if entry.VerifyURL != nil {
		rendered["verifyUrl"] = *entry.VerifyURL
	}
	if entry.Cookie != nil {
		rendered["cookie"] = *entry.Cookie
	}
	return rendered
}

func tcpRoutes(entries []v1.ProxyTCPRoute) []map[string]any {
	result := make([]map[string]any, 0, len(entries))
	for _, route := range entries {
		result = append(result, map[string]any{
			"id":               route.ID,
			"appId":            route.App,
			"protocol":         route.Protocol,
			"port":             route.Port,
			"host":             route.Host,
			"targets":          targets(route.Targets),
			"allowedAddresses": nonNil(route.AllowedAddresses),
		})
	}
	return result
}

func targets(entries []v1.ProxyTarget) []map[string]string {
	result := make([]map[string]string, 0, len(entries))
	for _, target := range entries {
		result = append(result, map[string]string{"address": target.Address, "serverId": target.Server})
	}
	return result
}

func seconds(value int) string {
	return strconv.Itoa(value) + "s"
}

func nonNil(values []string) []string {
	if values == nil {
		return []string{}
	}
	return values
}
