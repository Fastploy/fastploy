package volumes

import (
	"context"
	"errors"
	"strings"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

// maxErrorBytes keeps the error well within the hello's 16 KiB and the facts' 4,000-character detail.
const maxErrorBytes = 1000

// Facts are the volume filesystem's facts for the hello: null before install step 6 made it (and after an uninstall
// that kept it), its error when it is not mounted as it must be (fastploy-volumes.service failed at boot, or
// something took it apart since), or a warning when the root does not wholly hold the loop file.
func (v Volumes) Facts(ctx context.Context) *v1.VolumeFsFacts {
	choice, err := v.state()
	if errors.Is(err, ErrNotMade) {
		return nil
	}
	facts := &v1.VolumeFsFacts{Kind: "loop"}
	if choice.Device != "" {
		facts.Kind = "device"
	}
	fail := func(message string) *v1.VolumeFsFacts {
		if len(message) > maxErrorBytes {
			message = strings.ToValidUTF8(message[:maxErrorBytes], "")
		}
		facts.Error = &message
		return facts
	}
	if err != nil {
		return fail(err.Error())
	}
	if mounted, err := v.Mounted(ctx, choice); err != nil || !mounted {
		message := "The volume filesystem is not mounted."
		// The unit stays active once it mounted the filesystem; failed, systemd has it try again.
		if _, inactive := v.Host.Run(ctx, "systemctl", "is-active", UnitName); inactive != nil {
			message = UnitName + " failed: " + v.lastMessage(ctx)
		}
		return fail(message)
	}
	space, err := v.Host.Filesystem(v.Paths.Mount)
	if err != nil {
		return fail(err.Error())
	}
	facts.SizeBytes, facts.FreeBytes = space.SizeBytes, space.FreeBytes
	info, err := v.Host.Run(ctx, "xfs_info", v.Paths.Mount)
	facts.Reflink = err == nil && strings.Contains(string(info), "reflink=1")
	if choice.Device == "" {
		// Mounted, but a loop file the root does not wholly hold is a warning: boot could not fill its holes.
		if file, err := v.Host.Stat(v.Paths.LoopFile); err == nil {
			if warning, _ := v.sparse(file.Size()); warning != "" {
				return fail(warning)
			}
		}
	}
	return facts
}

// lastMessage is the last line `boot volumes` wrote, which holds why it failed. `--unit` would add what systemd says
// of the unit after it.
func (v Volumes) lastMessage(ctx context.Context) string {
	output, err := v.Host.Run(ctx, "journalctl", "_SYSTEMD_UNIT="+UnitName, "--lines", "1", "--no-pager", "--output",
		"cat")
	if message := strings.TrimSpace(string(output)); err == nil && message != "" {
		return message
	}
	return "see `journalctl --unit " + UnitName + "`."
}
