package runtime

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"os"
	"slices"
	"strings"

	"github.com/fastploy/fastploy/agent/internal/volumes/image"
)

// SystemMountHost makes image mounts in the host's mount namespace through nsenter, as the volumes are staged
// (image.InHostNamespace), and reads the host's mounts from its init's mountinfo.
type SystemMountHost struct {
	// MountInfo is the host's mount table; /proc/1/mountinfo when empty.
	MountInfo string
}

func (h SystemMountHost) Share(ctx context.Context, directory string) error {
	mounted, err := h.Mounted(directory)
	if err != nil {
		return err
	}
	script := "mkdir -p -m 0755 \"$1\""
	if !mounted {
		script += " && mount --bind \"$1\" \"$1\""
	}
	script += " && mount --make-rshared \"$1\""
	_, err = image.InHostNamespace(ctx, "sh", "-c", script, "share", directory)
	return err
}

func (h SystemMountHost) Mount(ctx context.Context, mounts []HostMount, target string) error {
	if len(mounts) != 1 {
		// The overlay snapshotter answers a view with one mount: a bind of a one-layer image, an overlay of several.
		return fmt.Errorf("a view of %d mounts cannot be mounted at one directory", len(mounts))
	}
	view := mounts[0]
	options := []string{"ro"}
	for _, option := range view.Options {
		if option != "rw" && option != "ro" {
			options = append(options, option)
		}
	}
	args := []string{"-o", strings.Join(options, ",")}
	if view.Type != "bind" {
		args = append(args, "-t", view.Type)
	} else if !slices.Contains(options, "bind") && !slices.Contains(options, "rbind") {
		args = append(args, "--bind")
	}
	if _, err := image.InHostNamespace(ctx, "mkdir", "-p", "-m", "0755", target); err != nil {
		return err
	}
	_, err := image.InHostNamespace(ctx, "mount", append(args, view.Source, target)...)
	return err
}

func (h SystemMountHost) Release(ctx context.Context, directory string) error {
	if _, err := os.Stat(directory); errors.Is(err, os.ErrNotExist) {
		return nil
	}
	mounted, err := h.Mounted(directory)
	if err != nil {
		return err
	}
	if mounted {
		if _, err := image.InHostNamespace(ctx, "umount", "--recursive", directory); err != nil {
			return err
		}
	}
	_, err = image.InHostNamespace(ctx, "rm", "-rf", "--one-file-system", directory)
	return err
}

func (h SystemMountHost) Mounted(path string) (bool, error) {
	source := h.MountInfo
	if source == "" {
		source = "/proc/1/mountinfo"
	}
	file, err := os.Open(source)
	if err != nil {
		return false, err
	}
	defer file.Close()
	scanner := bufio.NewScanner(file)
	scanner.Buffer(make([]byte, 64*1024), 1024*1024)
	for scanner.Scan() {
		// The mount point is the fifth field, with spaces and other bytes as octal escapes.
		if fields := strings.Fields(scanner.Text()); len(fields) > 4 && unescapeMountInfo(fields[4]) == path {
			return true, nil
		}
	}
	return false, scanner.Err()
}

// unescapeMountInfo turns mountinfo's octal escapes (\040 for a space) back into their bytes.
func unescapeMountInfo(field string) string {
	if !strings.Contains(field, `\`) {
		return field
	}
	var out strings.Builder
	for i := 0; i < len(field); i++ {
		if field[i] == '\\' && i+3 < len(field) {
			var value byte
			if _, err := fmt.Sscanf(field[i+1:i+4], "%03o", &value); err == nil {
				out.WriteByte(value)
				i += 3
				continue
			}
		}
		out.WriteByte(field[i])
	}
	return out.String()
}
