package firewall

import (
	"fmt"
	"slices"
	"strings"
	"testing"
)

// Global flushes, and the ways around a naive check that it must still see.
func TestScanPolicyFindsGlobalFlushesOutsideCommentsAndStrings(t *testing.T) {
	for name, content := range map[string]string{
		"a flush":                  "flush ruleset\n",
		"with a semicolon":         "table inet a {}; flush ruleset;\n",
		"across lines":             "flush\nruleset\n",
		"inside a continued word":  "flu\\\nsh ruleset\n",
		"after a statement":        "add table inet a\n  flush   ruleset  # comment\n",
		"tab separated":            "flush\truleset\n",
		"continued over two lines": "flush \\\n\\\nruleset\n",
		// nft ends a comment at the newline, backslash or not, so the flush on the next line runs.
		"after a comment ending in a backslash":             "# note \\\nflush ruleset\n",
		"after a statement's comment ending in a backslash": "add table inet a # note \\\nflush ruleset\n",
	} {
		if scan := scanPolicy(content); !scan.globalFlush {
			t.Errorf("%s: missed in %q", name, content)
		}
	}
	for name, content := range map[string]string{
		"in a comment":          "# flush ruleset\n",
		"in a string":           `add table inet note { comment "flush ruleset"; }` + "\n",
		"a table flush":         "flush table inet filter\n",
		"split by punctuation":  "flush;ruleset\n",
		"ruleset alone":         "list ruleset\n",
		"another word between":  "flush table ruleset\n",
		"in a rule's comment":   `add rule inet a input counter comment "flush ruleset"` + "\n",
		"an escaped quote":      `add table inet x { comment "a \" flush ruleset"; }` + "\n",
		"flush at the file end": "flush",
	} {
		if scan := scanPolicy(content); scan.globalFlush {
			t.Errorf("%s: a global flush in %q", name, content)
		}
	}
}

func TestScanPolicyFollowsOnlyLiteralAbsoluteIncludes(t *testing.T) {
	scan := scanPolicy("include \"/etc/nftables.d/*.nft\"\ninclude \"/etc/a?.nft\" # two\n")
	if scan.invalid || !slices.Equal(scan.includes, []string{"/etc/nftables.d/*.nft", "/etc/a?.nft"}) {
		t.Fatalf("scan %+v", scan)
	}
	for name, content := range map[string]string{
		"relative":                              `include "relative-policy.nft"`,
		"a variable":                            "define file = \"/etc/a.nft\"\ninclude $file",
		"a bare word":                           "include etc",
		"a character class":                     `include "/etc/[ab].nft"`,
		"an escape in the name":                 `include "/etc/a\".nft"`,
		"over two lines":                        "include \"/etc/\nb.nft\"",
		"at the end of the file":                "include",
		"an unterminated string":                `add table inet a { comment "open`,
		"a continuation at the end":             "add table inet a \\",
		"a continuation at the last line's end": "add table inet a \\\n",
		"a space in the name":                   `include "/etc/a b.nft"`,
	} {
		if scan := scanPolicy(content); !scan.invalid {
			t.Errorf("%s: followed %q as %+v", name, content, scan)
		}
	}
}

func TestCheckPolicyWalksIncludesRecursively(t *testing.T) {
	host := ubuntu()
	host.files[systemConfig] = "table inet filter {}\ninclude \"/etc/nftables-proof/outer.nft\"\ninclude \"/etc/missing/*.nft\"\n"
	host.files["/etc/nftables-proof/outer.nft"] = "include \"/etc/nftables-proof/inner-*.nft\"\n"
	host.files["/etc/nftables-proof/inner-policy.nft"] = "add table inet operator\n"
	if err := checkPolicy(host, systemConfig, 0); err != nil {
		t.Fatal(err)
	}
	host.files["/etc/nftables-proof/inner-late.nft"] = "flush\nruleset\n"
	if err := checkPolicy(host, systemConfig, 0); err == nil || !strings.Contains(err.Error(), "inner-late.nft") {
		t.Fatalf("err = %v", err)
	}
	host.files["/etc/nftables-proof/inner-late.nft"] = `include "relative.nft"`
	if err := checkPolicy(host, systemConfig, 0); err == nil || !strings.Contains(err.Error(), "literal absolute include") {
		t.Fatalf("err = %v", err)
	}
}

func TestCheckPolicyStopsAnIncludeChainDeeperThan32(t *testing.T) {
	host := ubuntu()
	host.files[systemConfig] = `include "/etc/chain/0.nft"` + "\n"
	for depth := range maxIncludeDepth + 1 {
		host.files[fmt.Sprintf("/etc/chain/%d.nft", depth)] = fmt.Sprintf("include \"/etc/chain/%d.nft\"\n", depth+1)
	}
	if err := checkPolicy(host, systemConfig, 0); err == nil || !strings.Contains(err.Error(), "depth exceeds 32") {
		t.Fatalf("err = %v", err)
	}
	// A loop is a chain without end.
	host.files[systemConfig] = `include "/etc/nftables.conf"`
	if err := checkPolicy(host, systemConfig, 0); err == nil {
		t.Fatal("followed an include loop")
	}
}
