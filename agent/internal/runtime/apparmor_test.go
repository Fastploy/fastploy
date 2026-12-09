package runtime

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// fakeAppArmor is a system whose sysctl, loaded profiles and apparmor_parser are files in a temporary directory; the
// parser writes the policy it was given to policy.
func fakeAppArmor(t *testing.T, restrict, profiles *string, parserExit int) (*AppArmor, string) {
	t.Helper()
	dir := t.TempDir()
	armor := &AppArmor{RestrictPath: filepath.Join(dir, "restrict"), ProfilesPath: filepath.Join(dir, "profiles"),
		Parser: filepath.Join(dir, "apparmor_parser")}
	if restrict != nil {
		writeFile(t, armor.RestrictPath, *restrict)
	}
	if profiles != nil {
		writeFile(t, armor.ProfilesPath, *profiles)
	}
	policy := filepath.Join(dir, "policy")
	script := "#!/bin/sh\necho \"$@\" > " + filepath.Join(dir, "args") + "\ncat > " + policy + "\n"
	if parserExit != 0 {
		script += "echo 'apparmor_parser: Unable to replace' >&2\nexit 1\n"
	}
	if err := os.WriteFile(armor.Parser, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	return armor, policy
}

func writeFile(t *testing.T, path, content string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}

func sysctlText(value string) *string { return &value }

func TestABuildNeedsNoAppArmorProfileWhereNothingRestrictsUserNamespaces(t *testing.T) {
	for name, armor := range map[string][2]*string{
		"no sysctl":       {nil, sysctlText("")},
		"sysctl off":      {sysctlText("0\n"), sysctlText("")},
		"AppArmor is off": {sysctlText("1\n"), nil},
	} {
		t.Run(name, func(t *testing.T) {
			system, policy := fakeAppArmor(t, armor[0], armor[1], 0)
			profile, err := system.BuildProfile()
			if err != nil || profile != "" {
				t.Fatalf("%q %v", profile, err)
			}
			if _, err := os.Stat(policy); err == nil {
				t.Fatal("the parser ran")
			}
		})
	}
}

func TestABuildLoadsItsAppArmorProfileWhereUserNamespacesAreRestricted(t *testing.T) {
	system, policy := fakeAppArmor(t, sysctlText("1\n"), sysctlText("docker-default (enforce)\n"), 0)

	profile, err := system.BuildProfile()
	if err != nil || profile != BuildAppArmorProfile {
		t.Fatalf("%q %v", profile, err)
	}
	loaded, err := os.ReadFile(policy)
	if err != nil {
		t.Fatal(err)
	}
	if string(loaded) != buildAppArmorPolicy || !strings.Contains(string(loaded), "userns,") ||
		!strings.Contains(string(loaded), "flags=(unconfined)") {
		t.Fatalf("%s", loaded)
	}
	args, _ := os.ReadFile(filepath.Join(filepath.Dir(policy), "args"))
	if strings.TrimSpace(string(args)) != "--replace --write-cache" {
		t.Fatalf("%s", args)
	}
}

func TestABuildUsesItsAppArmorProfileOnceLoaded(t *testing.T) {
	system, policy := fakeAppArmor(t, sysctlText("1\n"), sysctlText(BuildAppArmorProfile+" (unconfined)\n"), 0)

	if profile, err := system.BuildProfile(); err != nil || profile != BuildAppArmorProfile {
		t.Fatalf("%q %v", profile, err)
	}
	if _, err := os.Stat(policy); err == nil {
		t.Fatal("the parser ran again")
	}
}

func TestABuildSaysWhyItsAppArmorProfileCouldNotBeLoaded(t *testing.T) {
	system, _ := fakeAppArmor(t, sysctlText("1\n"), sysctlText(""), 1)

	_, err := system.BuildProfile()
	if err == nil || !strings.Contains(err.Error(), "AppArmor restricts user namespaces on this Server") ||
		!strings.Contains(err.Error(), "Unable to replace") {
		t.Fatalf("%v", err)
	}
}

// Uninstall unloads the build's profile and deletes its cache, and leaves a Server that never loaded it as it is.
func TestUninstallRemovesTheBuildsAppArmorProfile(t *testing.T) {
	system, policy := fakeAppArmor(t, sysctlText("1\n"), sysctlText(BuildAppArmorProfile+" (unconfined)\n"), 0)
	cache := filepath.Join(filepath.Dir(policy), "cache", "abc123")
	if err := os.MkdirAll(cache, 0o755); err != nil {
		t.Fatal(err)
	}
	writeFile(t, filepath.Join(cache, BuildAppArmorProfile), "compiled")
	system.Cache = filepath.Join(filepath.Dir(policy), "cache", "*", BuildAppArmorProfile)

	if err := system.Remove(); err != nil {
		t.Fatal(err)
	}
	args, _ := os.ReadFile(filepath.Join(filepath.Dir(policy), "args"))
	if removed, _ := os.ReadFile(policy); strings.TrimSpace(string(args)) != "--remove" ||
		string(removed) != buildAppArmorPolicy {
		t.Fatalf("args %q, policy %q", args, removed)
	}
	if _, err := os.Stat(filepath.Join(cache, BuildAppArmorProfile)); err == nil {
		t.Fatal("the profile's cache is still there")
	}

	never, policy := fakeAppArmor(t, sysctlText("1\n"), sysctlText("docker-default (enforce)\n"), 0)
	never.Cache = filepath.Join(filepath.Dir(policy), "none", "*")
	if err := never.Remove(); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(policy); err == nil {
		t.Fatal("the parser ran for a profile that was never loaded")
	}
}
