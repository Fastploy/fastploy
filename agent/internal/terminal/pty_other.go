//go:build !linux

package terminal

import "errors"

// StartInPTY needs Linux pseudo-terminals; Servers run Linux, and the Agent only builds for it.
func StartInPTY([]string, []string) (Shell, error) {
	return nil, errors.New("the Server terminal needs Linux")
}
