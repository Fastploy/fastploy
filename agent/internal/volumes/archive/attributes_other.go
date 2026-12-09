// SPDX-License-Identifier: Apache-2.0

//go:build !linux

package archive

import (
	"errors"
	"os"
)

// readAttributes reads none: volumes live on Linux, and other systems are for the tests.
func readAttributes(string) (map[string]string, error) { return nil, nil }

// writeAttributes refuses attributes it cannot set, rather than drop them.
func writeAttributes(_ *os.File, attributes map[string]string) error {
	if len(attributes) > 0 {
		return errors.New("extended attributes are written on Linux only")
	}
	return nil
}
