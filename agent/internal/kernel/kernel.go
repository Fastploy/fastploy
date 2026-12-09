// Package kernel chooses the kernel a Server boots: the one every boot uses, and one a restart tries once.
package kernel

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"regexp"
	"strconv"
	"time"
)

const (
	// grubConfigPath is the boot menu update-grub writes; its entry IDs name each installed kernel.
	grubConfigPath = "/boot/grub/grub.cfg"
	// kernelPinPath sorts after Ubuntu's own GRUB settings, so the kernel Fastploy chose wins.
	kernelPinPath = "/etc/default/grub.d/99-fastploy-kernel.cfg"
)

var (
	kernelRelease = regexp.MustCompile(`^[0-9][0-9A-Za-z.+_~-]{0,127}$`)
	grubSubmenu   = regexp.MustCompile(`submenu '[^']*' \$menuentry_id_option '(gnulinux-advanced-[0-9A-Za-z-]+)'`)
	grubEntryID   = regexp.MustCompile(`^[0-9A-Za-z._>+~-]+$`)
)

// ErrNoGRUB is PrepareBoot's answer on a Server that boots without GRUB, whose kernel Fastploy cannot choose.
var ErrNoGRUB = errors.New("this Server does not boot with GRUB, so Fastploy cannot choose its kernel")

// grubEntry is the menu path GRUB_DEFAULT and grub-reboot take for one kernel, such as
// "gnulinux-advanced-UUID>gnulinux-7.0.0-38-generic-advanced-UUID". The IDs come from update-grub's own menu,
// not from the kernel name, so a restart boots exactly the kernel Fastploy named.
func grubEntry(config, kernel string) (string, error) {
	if !kernelRelease.MatchString(kernel) {
		return "", fmt.Errorf("%q is not a kernel release", kernel)
	}
	entry := regexp.MustCompile(`menuentry '[^']*' [^\n]*\$menuentry_id_option '(gnulinux-` +
		regexp.QuoteMeta(kernel) + `-advanced-[0-9A-Za-z-]+)'`).FindStringSubmatch(config)
	if entry == nil {
		return "", fmt.Errorf("kernel %s is not in the boot menu", kernel)
	}
	path := entry[1]
	// Ubuntu lists every kernel under "Advanced options"; with GRUB_DISABLE_SUBMENU they sit at the top level.
	if submenu := grubSubmenu.FindStringSubmatch(config); submenu != nil {
		path = submenu[1] + ">" + path
	}
	if !grubEntryID.MatchString(path) {
		return "", fmt.Errorf("unexpected boot menu entry %q", path)
	}
	return path, nil
}

// bootScript makes `fallback` the kernel every boot uses and, when `kernel` differs, boots `kernel` once:
// grub-reboot lasts one boot, so a kernel that does not come up hands the next boot back to the fallback.
func bootScript(config, kernel, fallback string) (string, error) {
	fallbackEntry, err := grubEntry(config, fallback)
	if err != nil {
		return "", err
	}
	script := fmt.Sprintf("printf '%%s\\n' '# Fastploy chooses the kernel this Server boots; it changes this file.' "+
		"'GRUB_DEFAULT=\"%s\"' > %s && update-grub", fallbackEntry, kernelPinPath)
	if kernel == fallback {
		return script, nil
	}
	kernelEntry, err := grubEntry(config, kernel)
	if err != nil {
		return "", err
	}
	return script + fmt.Sprintf(" && grub-reboot '%s'", kernelEntry), nil
}

// PrepareBoot sets the boot kernels outside the Agent's sandbox, as a transient unit in the journal.
func PrepareBoot(ctx context.Context, kernel, fallback string) error {
	config, err := os.ReadFile(grubConfigPath)
	if errors.Is(err, os.ErrNotExist) {
		return ErrNoGRUB
	}
	if err != nil {
		return err
	}
	script, err := bootScript(string(config), kernel, fallback)
	if err != nil {
		return err
	}
	unit := "fastploy-boot-kernel-" + strconv.FormatInt(time.Now().UnixNano(), 36)
	output, err := exec.CommandContext(ctx, "systemd-run", "--wait", "--pipe", "--quiet", "--collect",
		"--unit", unit, "--property", "RuntimeMaxSec=600", "/bin/sh", "-c", script).CombinedOutput()
	if err != nil {
		return fmt.Errorf("%w: %s", err, tail(string(output)))
	}
	return nil
}

// outputLimit keeps the end of a command's output, where it says what failed.
const outputLimit = 8 << 10

func tail(output string) string {
	if len(output) > outputLimit {
		return output[len(output)-outputLimit:]
	}
	return output
}
