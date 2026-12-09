package v1

import "time"

// SecurityReport is POST /v1/reports/security, signed (report.security.json): schema 1 of the report
// agent/internal/hostsecurity collects, defined here on its own so a change to the collector never changes protocol 1.
// Every field is always sent: BlockedDrops is {} when nothing was dropped.
type SecurityReport struct {
	SchemaVersion       int                            `json:"schemaVersion"`
	CollectedAt         time.Time                      `json:"collectedAt"`
	OS                  SecurityReportOS               `json:"os"`
	Kernel              SecurityReportKernel           `json:"kernel"`
	BootID              string                         `json:"bootId"`
	UptimeSeconds       int64                          `json:"uptimeSeconds"`
	Updates             SecurityReportUpdates          `json:"updates"`
	AutomaticUpdates    SecurityReportAutomaticUpdates `json:"automaticUpdates"`
	RestartRequired     SecurityReportRestartRequired  `json:"restartRequired"`
	SSH                 SecurityReportSSH              `json:"ssh"`
	Accounts            SecurityReportAccounts         `json:"accounts"`
	Listening           []SecurityReportListener       `json:"listening"`
	Firewall            SecurityReportFirewall         `json:"firewall"`
	Sysctl              map[string]string              `json:"sysctl"`
	FileModes           map[string]string              `json:"fileModes"`
	TimeSynchronized    *bool                          `json:"timeSynchronized"`
	RootDiskUsedPercent *int                           `json:"rootDiskUsedPercent"`
	FailedUnits         []string                       `json:"failedUnits"`
	SignIns             SecurityReportSignIns          `json:"signIns"`
	SSHKeys             SecurityReportSSHKeys          `json:"sshKeys"`
	// Errors names each part of the report that could not be read, so a gap is never mistaken for a pass.
	Errors []string `json:"errors"`
}

type SecurityReportOS struct {
	ID         string `json:"id"`
	VersionID  string `json:"versionId"`
	PrettyName string `json:"prettyName"`
	Codename   string `json:"codename"`
}

type SecurityReportKernel struct {
	Running         string   `json:"running"`
	NewestInstalled string   `json:"newestInstalled"`
	Installed       []string `json:"installed"`
}

type SecurityReportUpdates struct {
	SecurityCount    int        `json:"securityCount"`
	OtherCount       int        `json:"otherCount"`
	SecurityPackages []string   `json:"securityPackages"`
	OtherPackages    []string   `json:"otherPackages"`
	ListsRefreshedAt *time.Time `json:"listsRefreshedAt"`
}

type SecurityReportAutomaticUpdates struct {
	Installed bool       `json:"installed"`
	Enabled   bool       `json:"enabled"`
	LastRunAt *time.Time `json:"lastRunAt"`
}

type SecurityReportRestartRequired struct {
	Required bool       `json:"required"`
	Since    *time.Time `json:"since"`
	Packages []string   `json:"packages"`
}

type SecurityReportSSH struct {
	Installed                    bool   `json:"installed"`
	Active                       bool   `json:"active"`
	PasswordAuthentication       string `json:"passwordAuthentication"`
	KbdInteractiveAuthentication string `json:"kbdInteractiveAuthentication"`
	PermitRootLogin              string `json:"permitRootLogin"`
	PermitEmptyPasswords         string `json:"permitEmptyPasswords"`
	PubkeyAuthentication         string `json:"pubkeyAuthentication"`
	Ports                        []int  `json:"ports"`
}

type SecurityReportAccounts struct {
	ExtraRootAccounts     []string                   `json:"extraRootAccounts"`
	EmptyPasswordAccounts []string                   `json:"emptyPasswordAccounts"`
	PasswordAccounts      []string                   `json:"passwordAccounts"`
	KeyAccounts           []SecurityReportKeyAccount `json:"keyAccounts"`
	Administrators        []string                   `json:"administrators"`
}

type SecurityReportKeyAccount struct {
	Name string `json:"name"`
	Keys int    `json:"keys"`
}

type SecurityReportListener struct {
	Protocol  string   `json:"protocol"`
	Address   string   `json:"address"`
	Port      int      `json:"port"`
	Processes []string `json:"processes"`
	Scope     string   `json:"scope"`
}

// SecurityReportFirewall counts the packets of blocked visitors since the last report, by country code or
// "addresses", in BlockedDrops. Filtering is whether the lockdown's chain is loaded in the Agent's table.
type SecurityReportFirewall struct {
	NftablesTables []string         `json:"nftablesTables"`
	UfwActive      bool             `json:"ufwActive"`
	Filtering      bool             `json:"filtering"`
	BlockedDrops   map[string]int64 `json:"blockedDrops"`
}

type SecurityReportSignIns struct {
	Entries           []SecurityReportSignIn `json:"entries"`
	Wtmp              bool                   `json:"wtmp"`
	Journal           bool                   `json:"journal"`
	JournalPersistent bool                   `json:"journalPersistent"`
}

type SecurityReportSignIn struct {
	At             time.Time `json:"at"`
	Account        string    `json:"account"`
	Source         string    `json:"source"`
	Method         string    `json:"method"`
	KeyFingerprint string    `json:"keyFingerprint"`
	Identity       string    `json:"identity"`
	Line           string    `json:"line"`
}

type SecurityReportSSHKeys struct {
	Keys           []SecurityReportSSHKey `json:"keys"`
	MalformedLines int                    `json:"malformedLines"`
	Truncated      bool                   `json:"truncated"`
}

type SecurityReportSSHKey struct {
	Account     string `json:"account"`
	Type        string `json:"type"`
	Fingerprint string `json:"fingerprint"`
	Comment     string `json:"comment"`
	From        string `json:"from"`
	Command     string `json:"command"`
	Options     string `json:"options"`
	File        string `json:"file"`
}
