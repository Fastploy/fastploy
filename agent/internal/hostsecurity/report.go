// Package hostsecurity reads the security state of the Server's operating system. It only reads: the
// report feeds Fastploy's findings, and every change to the host is a separate, typed action.
package hostsecurity

import (
	"context"
	"time"
)

// SchemaVersion changes whenever a field's meaning changes, so the control plane can reject a report it
// would misread.
const SchemaVersion = 1

type Report struct {
	SchemaVersion       int               `json:"schemaVersion"`
	CollectedAt         time.Time         `json:"collectedAt"`
	OS                  OS                `json:"os"`
	Kernel              Kernel            `json:"kernel"`
	BootID              string            `json:"bootId"`
	UptimeSeconds       int64             `json:"uptimeSeconds"`
	Updates             Updates           `json:"updates"`
	AutomaticUpdates    AutomaticUpdates  `json:"automaticUpdates"`
	RestartRequired     RestartRequired   `json:"restartRequired"`
	SSH                 SSH               `json:"ssh"`
	Accounts            Accounts          `json:"accounts"`
	Listening           []Listener        `json:"listening"`
	Firewall            Firewall          `json:"firewall"`
	Sysctl              map[string]string `json:"sysctl"`
	FileModes           map[string]string `json:"fileModes"`
	TimeSynchronized    *bool             `json:"timeSynchronized"`
	RootDiskUsedPercent *int              `json:"rootDiskUsedPercent"`
	FailedUnits         []string          `json:"failedUnits"`
	SignIns             SignIns           `json:"signIns"`
	SSHKeys             SSHKeys           `json:"sshKeys"`
	// Errors names each part of the report that could not be read, so a gap is never mistaken for a pass.
	Errors []string `json:"errors"`
}

type OS struct {
	ID         string `json:"id"`
	VersionID  string `json:"versionId"`
	PrettyName string `json:"prettyName"`
	Codename   string `json:"codename"`
}

type Kernel struct {
	Running         string `json:"running"`
	NewestInstalled string `json:"newestInstalled"`
	// Installed lists every kernel the Server can boot, newest first, so Fastploy can pick one.
	Installed []string `json:"installed"`
}

// Collect reads every part of the report. A part that fails leaves its zero value and an entry in Errors.
func Collect(ctx context.Context, host Host, now time.Time) Report {
	report := Report{
		SchemaVersion: SchemaVersion,
		CollectedAt:   now.UTC(),
		Sysctl:        map[string]string{},
		FileModes:     map[string]string{},
		Listening:     []Listener{},
		FailedUnits:   []string{},
		Errors:        []string{},
	}
	parts := []struct {
		name    string
		collect func(context.Context, Host, *Report) error
	}{
		{"os", collectOS},
		{"kernel", collectKernel},
		{"boot", collectBoot},
		{"updates", collectUpdates},
		{"automatic updates", collectAutomaticUpdates},
		{"restart", collectRestartRequired},
		{"ssh", collectSSH},
		{"accounts", collectAccounts},
		{"listening sockets", collectListening},
		{"firewall", collectFirewall},
		{"kernel settings", collectSysctl},
		{"file permissions", collectFileModes},
		{"time sync", collectTimeSync},
		{"disk", collectDisk},
		{"failed services", collectFailedUnits},
		{"sign-ins", collectSignIns},
		{"ssh keys", collectSSHKeys},
	}
	for _, part := range parts {
		if err := part.collect(ctx, host, &report); err != nil {
			report.Errors = append(report.Errors, part.name+": "+err.Error())
		}
	}
	return report
}
