package netstack

import (
	"bytes"
	"fmt"
	"os"
	"path/filepath"
)

// SystemResolvConf is where the containers' resolv.conf is kept on the running Server.
const SystemResolvConf = "/run/fastploy/net/resolv.conf"

// ResolvConf writes the containers' resolv.conf at path, naming the resolver on the Server's gateway, unless it holds
// that already, and answers path: each container mounts it read-only as /etc/resolv.conf. No search domain: private
// names are single labels, which the resolver answers as they are.
func (s *Stack) ResolvConf() (string, error) {
	subnet, err := s.Subnet()
	if err != nil {
		return "", err
	}
	if !subnet.IsValid() {
		return "", ErrNoSubnet
	}
	path := s.ResolvPath
	if path == "" {
		path = SystemResolvConf
	}
	want := fmt.Appendf(nil, "# Fastploy's resolver: private names of this Environment, and every other name.\n"+
		"nameserver %s\noptions ndots:1 timeout:2 attempts:3\n", Gateway(subnet))
	if have, err := os.ReadFile(path); err == nil && bytes.Equal(have, want) {
		return path, nil
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return "", err
	}
	temporary, err := os.CreateTemp(filepath.Dir(path), ".resolv.conf.*")
	if err != nil {
		return "", err
	}
	defer func() { _ = os.Remove(temporary.Name()) }()
	if _, err := temporary.Write(want); err != nil {
		_ = temporary.Close()
		return "", err
	}
	if err := temporary.Chmod(0o644); err != nil {
		_ = temporary.Close()
		return "", err
	}
	if err := temporary.Close(); err != nil {
		return "", err
	}
	return path, os.Rename(temporary.Name(), path)
}
