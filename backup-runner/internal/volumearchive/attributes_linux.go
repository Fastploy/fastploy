// SPDX-License-Identifier: Apache-2.0

package volumearchive

import (
	"bytes"
	"errors"
	"os"

	"golang.org/x/sys/unix"
)

// readAttributes reads a file's or a directory's extended attributes, ACLs and capabilities included; none when its
// filesystem keeps none.
func readAttributes(path string) (map[string]string, error) {
	names, err := listAttributes(path)
	if err != nil || len(names) == 0 {
		return nil, err
	}
	attributes := map[string]string{}
	for _, name := range names {
		size, err := unix.Lgetxattr(path, name, nil)
		if errors.Is(err, unix.ENODATA) {
			continue
		}
		if err != nil {
			return nil, err
		}
		value := make([]byte, size)
		size, err = unix.Lgetxattr(path, name, value)
		if err != nil {
			return nil, err
		}
		attributes[name] = string(value[:size])
	}
	return attributes, nil
}

func listAttributes(path string) ([]string, error) {
	size, err := unix.Llistxattr(path, nil)
	if errors.Is(err, unix.ENOTSUP) || size == 0 {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	list := make([]byte, size)
	size, err = unix.Llistxattr(path, list)
	if err != nil {
		return nil, err
	}
	var names []string
	for _, name := range bytes.Split(list[:size], []byte{0}) {
		if len(name) > 0 {
			names = append(names, string(name))
		}
	}
	return names, nil
}

// writeAttributes sets extended attributes on an open file or directory.
func writeAttributes(file *os.File, attributes map[string]string) error {
	for name, value := range attributes {
		if err := unix.Fsetxattr(int(file.Fd()), name, []byte(value), 0); err != nil {
			return err
		}
	}
	return nil
}
