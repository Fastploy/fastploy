package hostsecurity

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"io/fs"
	"sort"
	"strings"
	"time"
)

type Updates struct {
	SecurityCount    int        `json:"securityCount"`
	OtherCount       int        `json:"otherCount"`
	SecurityPackages []string   `json:"securityPackages"`
	OtherPackages    []string   `json:"otherPackages"`
	ListsRefreshedAt *time.Time `json:"listsRefreshedAt"`
}

type AutomaticUpdates struct {
	Installed bool       `json:"installed"`
	Enabled   bool       `json:"enabled"`
	LastRunAt *time.Time `json:"lastRunAt"`
}

type RestartRequired struct {
	Required bool       `json:"required"`
	Since    *time.Time `json:"since"`
	Packages []string   `json:"packages"`
}

// packageListLimit keeps a report small on a Server that has not been updated for years.
const packageListLimit = 100

func collectUpdates(ctx context.Context, host Host, report *Report) error {
	report.Updates = Updates{SecurityPackages: []string{}, OtherPackages: []string{}}
	report.Updates.ListsRefreshedAt = newestModTime(host, "/var/lib/apt/lists/*Release")
	// A simulation needs no lock, so it never waits for, or blocks, an update that is running.
	output, err := host.Run(ctx, "apt-get", "-s", "-o", "Debug::NoLocking=1", "upgrade", "--with-new-pkgs")
	if err != nil {
		return err
	}
	security, other := parseSimulatedUpgrade(output)
	report.Updates.SecurityCount, report.Updates.OtherCount = len(security), len(other)
	report.Updates.SecurityPackages = limit(security)
	report.Updates.OtherPackages = limit(other)
	return nil
}

// parseSimulatedUpgrade splits apt's "Inst" lines by whether any origin of the new version is a security
// pocket: Ubuntu names it "<codename>-security", Debian "Debian-Security".
func parseSimulatedUpgrade(output []byte) (security, other []string) {
	scanner := bufio.NewScanner(bytes.NewReader(output))
	for scanner.Scan() {
		fields := strings.Fields(scanner.Text())
		if len(fields) < 2 || fields[0] != "Inst" {
			continue
		}
		if strings.Contains(strings.ToLower(scanner.Text()), "-security") {
			security = append(security, fields[1])
		} else {
			other = append(other, fields[1])
		}
	}
	return security, other
}

func limit(packages []string) []string {
	if packages == nil {
		return []string{}
	}
	if len(packages) > packageListLimit {
		return packages[:packageListLimit]
	}
	return packages
}

func collectAutomaticUpdates(ctx context.Context, host Host, report *Report) error {
	status, err := host.Run(ctx, "dpkg-query", "-W", "-f=${Status}", "unattended-upgrades")
	report.AutomaticUpdates.Installed = err == nil && strings.TrimSpace(string(status)) == "install ok installed"
	report.AutomaticUpdates.LastRunAt = modTime(host, "/var/lib/apt/periodic/unattended-upgrades-stamp")
	config, err := host.Run(ctx, "apt-config", "dump")
	if err != nil {
		return err
	}
	settings := parseAptConfig(config)
	report.AutomaticUpdates.Enabled = report.AutomaticUpdates.Installed &&
		enabledInterval(settings["APT::Periodic::Update-Package-Lists"]) &&
		enabledInterval(settings["APT::Periodic::Unattended-Upgrade"])
	return nil
}

// parseAptConfig reads `apt-config dump` lines such as `APT::Periodic::Unattended-Upgrade "1";`.
func parseAptConfig(output []byte) map[string]string {
	settings := map[string]string{}
	scanner := bufio.NewScanner(bytes.NewReader(output))
	for scanner.Scan() {
		name, value, found := strings.Cut(strings.TrimSpace(scanner.Text()), " ")
		if !found {
			continue
		}
		settings[name] = strings.Trim(strings.TrimSuffix(value, ";"), `"`)
	}
	return settings
}

// enabledInterval is apt's rule for a periodic interval: a number of days, where 0 or nothing turns it off.
func enabledInterval(value string) bool {
	return value != "" && value != "0"
}

func collectRestartRequired(_ context.Context, host Host, report *Report) error {
	report.RestartRequired = RestartRequired{Packages: []string{}}
	info, err := host.Stat("/var/run/reboot-required")
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	since := info.ModTime().UTC()
	report.RestartRequired.Required = true
	report.RestartRequired.Since = &since
	packages, err := host.ReadFile("/var/run/reboot-required.pkgs")
	if err != nil {
		return nil
	}
	report.RestartRequired.Packages = uniqueLines(packages)
	return nil
}

func uniqueLines(content []byte) []string {
	seen := map[string]bool{}
	lines := []string{}
	for _, line := range strings.Split(string(content), "\n") {
		line = strings.TrimSpace(line)
		if line != "" && !seen[line] {
			seen[line] = true
			lines = append(lines, line)
		}
	}
	sort.Strings(lines)
	return lines
}

func modTime(host Host, path string) *time.Time {
	info, err := host.Stat(path)
	if err != nil {
		return nil
	}
	value := info.ModTime().UTC()
	return &value
}

func newestModTime(host Host, pattern string) *time.Time {
	paths, err := host.Glob(pattern)
	if err != nil {
		return nil
	}
	var newest *time.Time
	for _, path := range paths {
		if value := modTime(host, path); value != nil && (newest == nil || value.After(*newest)) {
			newest = value
		}
	}
	return newest
}
