//go:build !linux

package image

import (
	"errors"
	"os"
)

// The driver runs on Linux only; elsewhere the package builds so its pure parts are tested on a developer's machine.
var errNotLinux = errors.New("volume images need Linux")

func identityOf(string) (fileIdentity, error)      { return fileIdentity{}, errNotLinux }
func reflink(string, string) error                 { return errNotLinux }
func syncFile(string) error                        { return errNotLinux }
func syncFilesystem(string) error                  { return errNotLinux }
func freeze(string) (func() error, error)          { return nil, errNotLinux }
func thawIfFrozen(string) error                    { return errNotLinux }
func filesystemSpace(string) (int64, int64, error) { return 0, 0, errNotLinux }
func allocatedOf(string) (int64, error)            { return 0, errNotLinux }
func ownerOf(string) (int, int, error)             { return 0, 0, errNotLinux }
func extentsOf(*os.File) ([]Extent, error)         { return nil, errNotLinux }

// Reserved is on Linux only, as Punch is.
func Reserved(*os.File) ([]Extent, error)            { return nil, errNotLinux }
func Punch(*os.File, int64, int64) error             { return errNotLinux }
func forget(*os.File, int64, int64)                  {}
func stagedSpace(string) (int64, int64, bool, error) { return 0, 0, false, errNotLinux }
func allowDiscard(string) error                      { return errNotLinux }
func trim(string) error                              { return errNotLinux }
