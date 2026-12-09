// Package certs serves the certificates the Agent writes as files, chosen by SNI: the exact name, then a one-label
// wildcard, then the Compute's default. A hostname a route serves is never answered with another name's
// certificate: until its own arrives, its handshake fails, so Cloudflare reports the origin as unreachable rather
// than meeting a wrong certificate.
package certs

import (
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"log/slog"
	"strings"

	"github.com/fastploy/fastploy/proxy/internal/config"
)

var (
	ErrNoCertificate = errors.New("no certificate for this name yet")
	ErrUnknownName   = errors.New("no certificate for this name")
)

// Store is one document's certificates, read-only once loaded.
type Store struct {
	byName       map[string]*tls.Certificate
	defaultCert  *tls.Certificate
	routed       map[string]bool
	routedSuffix map[string]bool
}

// Load reads every certificate of the document. With strict, a file that cannot be read fails the whole load;
// otherwise, as when restoring saved state at boot, that certificate is skipped and logged.
func Load(doc *config.Document, strict bool) (*Store, error) {
	store := &Store{
		byName:       map[string]*tls.Certificate{},
		routed:       map[string]bool{},
		routedSuffix: map[string]bool{},
	}
	for _, route := range doc.Routes {
		store.addRouted(route.Host)
	}
	for _, route := range doc.TCPRoutes {
		store.addRouted(route.Host)
	}

	for _, entry := range doc.Certificates {
		certificate, err := loadPair(entry)
		if err != nil {
			if strict {
				return nil, err
			}
			slog.Error("Skipping a certificate that cannot be loaded", "id", entry.ID, "error", err)
			continue
		}
		for _, name := range certificate.Leaf.DNSNames {
			name = strings.ToLower(name)
			if _, taken := store.byName[name]; !taken {
				store.byName[name] = certificate
			}
		}
		if entry.ID == doc.DefaultCertificate {
			store.defaultCert = certificate
		}
	}
	return store, nil
}

func loadPair(entry config.Certificate) (*tls.Certificate, error) {
	certificate, err := tls.LoadX509KeyPair(entry.CertFile, entry.KeyFile)
	if err != nil {
		return nil, fmt.Errorf("certificate %q: %w", entry.ID, err)
	}
	if certificate.Leaf == nil {
		leaf, err := x509.ParseCertificate(certificate.Certificate[0])
		if err != nil {
			return nil, fmt.Errorf("certificate %q: %w", entry.ID, err)
		}
		certificate.Leaf = leaf
	}
	return &certificate, nil
}

func (s *Store) addRouted(host string) {
	if suffix, ok := strings.CutPrefix(host, "*."); ok {
		s.routedSuffix[suffix] = true
		return
	}
	s.routed[host] = true
}

// Get is the certificate for a server name.
func (s *Store) Get(serverName string) (*tls.Certificate, error) {
	name, parent := splitName(serverName)
	if certificate := s.own(name, parent); certificate != nil {
		return certificate, nil
	}
	if name != "" && (s.routed[name] || (parent != "" && s.routedSuffix[parent])) {
		return nil, fmt.Errorf("%s: %w", name, ErrNoCertificate)
	}
	if s.defaultCert != nil {
		return s.defaultCert, nil
	}
	return nil, fmt.Errorf("%q: %w", name, ErrUnknownName)
}

// Covers reports whether a name has a certificate of its own, exact or wildcard.
func (s *Store) Covers(serverName string) bool {
	return s.own(splitName(serverName)) != nil
}

func (s *Store) own(name, parent string) *tls.Certificate {
	if certificate := s.byName[name]; certificate != nil {
		return certificate
	}
	if parent == "" {
		return nil
	}
	return s.byName["*."+parent]
}

// splitName is a server name in lower case without a final dot, and the name one label up.
func splitName(serverName string) (name, parent string) {
	name = strings.ToLower(strings.TrimSuffix(serverName, "."))
	if dot := strings.IndexByte(name, '.'); dot > 0 {
		parent = name[dot+1:]
	}
	return name, parent
}
