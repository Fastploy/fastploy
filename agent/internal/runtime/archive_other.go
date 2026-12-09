//go:build !linux

package runtime

import "archive/tar"

// archiveSource needs Linux's openat2 to resolve a path inside a container's root.
type archiveSource struct{}

func openArchive(string, string) (*archiveSource, error) { return nil, errArchivesNeedLinux }

func (*archiveSource) write(*tar.Writer) error { return errArchivesNeedLinux }

func (*archiveSource) close() {}
