package hostsecurity

import (
	"context"
	"path"
	"sort"
	"strings"
)

type Accounts struct {
	// ExtraRootAccounts has user ID 0 but is not root: full control under another name.
	ExtraRootAccounts []string `json:"extraRootAccounts"`
	// EmptyPasswordAccounts can sign in with no password at all wherever PAM allows it.
	EmptyPasswordAccounts []string `json:"emptyPasswordAccounts"`
	// PasswordAccounts have a login shell and a usable password.
	PasswordAccounts []string     `json:"passwordAccounts"`
	KeyAccounts      []KeyAccount `json:"keyAccounts"`
	Administrators   []string     `json:"administrators"`
}

type KeyAccount struct {
	Name string `json:"name"`
	Keys int    `json:"keys"`
}

type account struct {
	name  string
	uid   string
	home  string
	shell string
}

var administratorGroups = map[string]bool{"sudo": true, "admin": true, "wheel": true}

func collectAccounts(_ context.Context, host Host, report *Report) error {
	report.Accounts = Accounts{
		ExtraRootAccounts:     []string{},
		EmptyPasswordAccounts: []string{},
		PasswordAccounts:      []string{},
		KeyAccounts:           []KeyAccount{},
		Administrators:        []string{},
	}
	passwd, err := host.ReadFile("/etc/passwd")
	if err != nil {
		return err
	}
	accounts := parsePasswd(passwd)
	for _, account := range accounts {
		if account.uid == "0" && account.name != "root" {
			report.Accounts.ExtraRootAccounts = append(report.Accounts.ExtraRootAccounts, account.name)
		}
	}
	if report.Accounts.KeyAccounts, err = KeyAccounts(host); err != nil {
		return err
	}
	if group, err := host.ReadFile("/etc/group"); err == nil {
		report.Accounts.Administrators = administrators(group)
	}
	shadow, err := host.ReadFile("/etc/shadow")
	if err != nil {
		return err
	}
	classifyPasswords(&report.Accounts, accounts, parseShadow(shadow))
	return nil
}

// KeyAccounts lists the accounts that can sign in with an SSH key, with how many keys each has.
func KeyAccounts(host Host) ([]KeyAccount, error) {
	passwd, err := host.ReadFile("/etc/passwd")
	if err != nil {
		return nil, err
	}
	accounts := []KeyAccount{}
	for _, account := range parsePasswd(passwd) {
		if keys := countKeys(host, account); keys > 0 {
			accounts = append(accounts, KeyAccount{Name: account.name, Keys: keys})
		}
	}
	return accounts, nil
}

func parsePasswd(content []byte) []account {
	accounts := []account{}
	for _, line := range strings.Split(string(content), "\n") {
		fields := strings.Split(line, ":")
		if len(fields) != 7 || strings.HasPrefix(fields[0], "#") {
			continue
		}
		accounts = append(accounts, account{name: fields[0], uid: fields[2], home: fields[5], shell: fields[6]})
	}
	return accounts
}

func parseShadow(content []byte) map[string]string {
	hashes := map[string]string{}
	for _, line := range strings.Split(string(content), "\n") {
		name, rest, found := strings.Cut(line, ":")
		if !found || name == "" {
			continue
		}
		hash, _, _ := strings.Cut(rest, ":")
		hashes[name] = hash
	}
	return hashes
}

func classifyPasswords(accounts *Accounts, list []account, hashes map[string]string) {
	for _, account := range list {
		hash, known := hashes[account.name]
		switch {
		case !known:
		case hash == "":
			accounts.EmptyPasswordAccounts = append(accounts.EmptyPasswordAccounts, account.name)
		case canLogIn(account.shell) && !strings.HasPrefix(hash, "!") && !strings.HasPrefix(hash, "*"):
			accounts.PasswordAccounts = append(accounts.PasswordAccounts, account.name)
		}
	}
}

func canLogIn(shell string) bool {
	switch path.Base(shell) {
	case "nologin", "false", "sync", "shutdown", "halt", "":
		return false
	}
	return true
}

func countKeys(host Host, account account) int {
	if !canLogIn(account.shell) || account.home == "" {
		return 0
	}
	keys := 0
	for _, name := range []string{"authorized_keys", "authorized_keys2"} {
		content, err := host.ReadFile(path.Join(account.home, ".ssh", name))
		if err != nil {
			continue
		}
		for _, line := range strings.Split(string(content), "\n") {
			line = strings.TrimSpace(line)
			if line != "" && !strings.HasPrefix(line, "#") {
				keys++
			}
		}
	}
	return keys
}

func administrators(content []byte) []string {
	seen := map[string]bool{}
	for _, line := range strings.Split(string(content), "\n") {
		fields := strings.Split(line, ":")
		if len(fields) != 4 || !administratorGroups[fields[0]] {
			continue
		}
		for _, member := range strings.Split(fields[3], ",") {
			if member = strings.TrimSpace(member); member != "" {
				seen[member] = true
			}
		}
	}
	names := []string{}
	for name := range seen {
		names = append(names, name)
	}
	sort.Strings(names)
	return names
}
