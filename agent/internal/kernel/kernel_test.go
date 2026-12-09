package kernel

import (
	"strings"
	"testing"
)

// grubMenu is the shape of Ubuntu's update-grub output, with the lines Fastploy reads.
const grubMenu = `menuentry 'Ubuntu' --class ubuntu $menuentry_id_option 'gnulinux-simple-b897a4bd' {
}
submenu 'Advanced options for Ubuntu' $menuentry_id_option 'gnulinux-advanced-b897a4bd' {
	menuentry 'Ubuntu, with Linux 7.0.0-42-generic' --class ubuntu $menuentry_id_option 'gnulinux-7.0.0-42-generic-advanced-b897a4bd' {
	}
	menuentry 'Ubuntu, with Linux 7.0.0-42-generic (recovery mode)' --class ubuntu $menuentry_id_option 'gnulinux-7.0.0-42-generic-recovery-b897a4bd' {
	}
	menuentry 'Ubuntu, with Linux 7.0.0-38-generic' --class ubuntu $menuentry_id_option 'gnulinux-7.0.0-38-generic-advanced-b897a4bd' {
	}
}
`

func TestGrubEntryNamesTheKernelsOwnMenuEntry(t *testing.T) {
	entry, err := grubEntry(grubMenu, "7.0.0-38-generic")
	if err != nil || entry != "gnulinux-advanced-b897a4bd>gnulinux-7.0.0-38-generic-advanced-b897a4bd" {
		t.Fatalf("entry = %q, %v", entry, err)
	}
	// Without the submenu, the entry stands alone.
	flat := strings.ReplaceAll(grubMenu, "submenu 'Advanced options for Ubuntu' $menuentry_id_option 'gnulinux-advanced-b897a4bd' {", "")
	if entry, _ := grubEntry(flat, "7.0.0-42-generic"); entry != "gnulinux-7.0.0-42-generic-advanced-b897a4bd" {
		t.Fatalf("flat entry = %q", entry)
	}
	for _, kernel := range []string{"7.0.0-44-generic", "7.0.0-38-generic' && rm -rf / '", ""} {
		if _, err := grubEntry(grubMenu, kernel); err == nil {
			t.Errorf("found an entry for %q", kernel)
		}
	}
}

func TestBootScriptPinsTheFallbackAndTriesTheNewKernelOnce(t *testing.T) {
	script, err := bootScript(grubMenu, "7.0.0-42-generic", "7.0.0-38-generic")
	if err != nil {
		t.Fatal(err)
	}
	want := `printf '%s\n' '# Fastploy chooses the kernel this Server boots; it changes this file.' ` +
		`'GRUB_DEFAULT="gnulinux-advanced-b897a4bd>gnulinux-7.0.0-38-generic-advanced-b897a4bd"' > ` +
		`/etc/default/grub.d/99-fastploy-kernel.cfg && update-grub && ` +
		`grub-reboot 'gnulinux-advanced-b897a4bd>gnulinux-7.0.0-42-generic-advanced-b897a4bd'`
	if script != want {
		t.Fatalf("script =\n%s\nwant\n%s", script, want)
	}
	committed, _ := bootScript(grubMenu, "7.0.0-38-generic", "7.0.0-38-generic")
	if strings.Contains(committed, "grub-reboot") {
		t.Fatalf("a commit boots once: %s", committed)
	}
	if _, err := bootScript(grubMenu, "7.0.0-44-generic", "7.0.0-38-generic"); err == nil {
		t.Fatal("tried a kernel the menu does not have")
	}
}
