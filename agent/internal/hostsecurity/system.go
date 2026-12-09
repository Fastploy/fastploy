package hostsecurity

import (
	"context"
	"fmt"
	"path"
	"sort"
	"strconv"
	"strings"
)

// HardeningSysctls are the kernel settings the Standard lockdown sets. The report reads their current values
// so Fastploy can show which differ.
var HardeningSysctls = []string{
	"net.ipv4.conf.all.accept_redirects",
	"net.ipv4.conf.default.accept_redirects",
	"net.ipv6.conf.all.accept_redirects",
	"net.ipv6.conf.default.accept_redirects",
	"net.ipv4.conf.all.send_redirects",
	"net.ipv4.conf.default.send_redirects",
	"net.ipv4.conf.all.accept_source_route",
	"net.ipv6.conf.all.accept_source_route",
	"net.ipv4.tcp_syncookies",
	"net.ipv4.icmp_echo_ignore_broadcasts",
	"net.ipv4.icmp_ignore_bogus_error_responses",
	"kernel.randomize_va_space",
	"kernel.kptr_restrict",
	"kernel.dmesg_restrict",
	"fs.suid_dumpable",
}

// sensitiveFiles must not be writable, or in the case of shadow readable, by other users.
var sensitiveFiles = []string{"/etc/passwd", "/etc/shadow", "/etc/group", "/etc/ssh/sshd_config"}

func collectOS(_ context.Context, host Host, report *Report) error {
	content, err := host.ReadFile("/etc/os-release")
	if err != nil {
		return err
	}
	values := map[string]string{}
	for _, line := range strings.Split(string(content), "\n") {
		if name, value, found := strings.Cut(strings.TrimSpace(line), "="); found {
			values[name] = strings.Trim(value, `"'`)
		}
	}
	report.OS = OS{
		ID:         values["ID"],
		VersionID:  values["VERSION_ID"],
		PrettyName: values["PRETTY_NAME"],
		Codename:   values["VERSION_CODENAME"],
	}
	return nil
}

func collectKernel(_ context.Context, host Host, report *Report) error {
	running, err := host.ReadFile("/proc/sys/kernel/osrelease")
	if err != nil {
		return err
	}
	report.Kernel.Running = strings.TrimSpace(string(running))
	images, err := host.Glob("/boot/vmlinuz-*")
	if err != nil {
		return err
	}
	installed := []string{}
	for _, image := range images {
		installed = append(installed, strings.TrimPrefix(path.Base(image), "vmlinuz-"))
	}
	sort.SliceStable(installed, func(i, j int) bool { return compareVersions(installed[i], installed[j]) > 0 })
	report.Kernel.Installed = installed
	if len(installed) > 0 {
		report.Kernel.NewestInstalled = installed[0]
	}
	return nil
}

// compareVersions orders kernel release strings such as "6.8.0-45-generic" by their numeric parts, which is
// how the boot loader picks the newest kernel.
func compareVersions(left, right string) int {
	leftParts, rightParts := numericParts(left), numericParts(right)
	for index := 0; index < len(leftParts) && index < len(rightParts); index++ {
		if leftParts[index] != rightParts[index] {
			if leftParts[index] > rightParts[index] {
				return 1
			}
			return -1
		}
	}
	return len(leftParts) - len(rightParts)
}

func numericParts(version string) []int {
	parts := []int{}
	for _, field := range strings.FieldsFunc(version, func(r rune) bool { return r < '0' || r > '9' }) {
		if number, err := strconv.Atoi(field); err == nil {
			parts = append(parts, number)
		}
	}
	return parts
}

func collectBoot(_ context.Context, host Host, report *Report) error {
	bootID, err := host.ReadFile("/proc/sys/kernel/random/boot_id")
	if err != nil {
		return err
	}
	report.BootID = strings.TrimSpace(string(bootID))
	uptime, err := host.ReadFile("/proc/uptime")
	if err != nil {
		return err
	}
	seconds, _, _ := strings.Cut(strings.TrimSpace(string(uptime)), " ")
	value, err := strconv.ParseFloat(seconds, 64)
	if err != nil {
		return err
	}
	report.UptimeSeconds = int64(value)
	return nil
}

func collectSysctl(_ context.Context, host Host, report *Report) error {
	missing := []string{}
	for _, name := range HardeningSysctls {
		value, err := host.ReadFile("/proc/sys/" + strings.ReplaceAll(name, ".", "/"))
		if err != nil {
			missing = append(missing, name)
			continue
		}
		report.Sysctl[name] = strings.TrimSpace(string(value))
	}
	if len(missing) > 0 {
		return fmt.Errorf("unreadable: %s", strings.Join(missing, ", "))
	}
	return nil
}

func collectFileModes(_ context.Context, host Host, report *Report) error {
	for _, file := range sensitiveFiles {
		if info, err := host.Stat(file); err == nil {
			report.FileModes[file] = fmt.Sprintf("%04o", info.Mode().Perm())
		}
	}
	return nil
}

func collectTimeSync(ctx context.Context, host Host, report *Report) error {
	output, err := host.Run(ctx, "timedatectl", "show", "-p", "NTPSynchronized", "--value")
	if err != nil {
		return err
	}
	synchronized := strings.TrimSpace(string(output)) == "yes"
	report.TimeSynchronized = &synchronized
	return nil
}

func collectDisk(_ context.Context, host Host, report *Report) error {
	used, err := host.DiskUsedPercent("/")
	if err != nil {
		return err
	}
	report.RootDiskUsedPercent = &used
	return nil
}

func collectFailedUnits(ctx context.Context, host Host, report *Report) error {
	output, err := host.Run(ctx, "systemctl", "list-units", "--state=failed", "--no-legend", "--plain")
	if err != nil {
		return err
	}
	for _, line := range strings.Split(string(output), "\n") {
		if fields := strings.Fields(line); len(fields) > 0 {
			report.FailedUnits = append(report.FailedUnits, fields[0])
		}
	}
	return nil
}
