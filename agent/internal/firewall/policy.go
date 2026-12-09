package firewall

import (
	"errors"
	"fmt"
	"regexp"

	"github.com/fastploy/fastploy/agent/internal/hostpolicy"
)

// The system's own nftables configuration, which Ubuntu's nftables.service loads.
const (
	systemConfig = "/etc/nftables.conf"
	// combinedFile is what nftables.service loads instead: the system's configuration, then Fastploy's table, in one
	// transaction.
	combinedFile = "/etc/fastploy/nftables-system.nft"
	// savedConfig is the packaged configuration as it was before Fastploy took its global flush out, and managedHash
	// the SHA-256 of the configuration Fastploy wrote, so uninstalling restores it only when nobody changed it since.
	savedConfig = "/etc/fastploy/nftables.conf.before-fastploy"
	managedHash = "/etc/fastploy/nftables.conf.managed.sha256"
	// maxIncludeDepth bounds the include chain followed from systemConfig.
	maxIncludeDepth = 32
)

const combinedContent = `include "` + systemConfig + `"
include "` + tableFile + `"
`

// includePath is an include Fastploy can follow: a literal absolute path, or a glob of `*` and `?`.
var includePath = regexp.MustCompile(`^/[A-Za-z0-9_./*?-]+$`)

// policyScan is what one nftables file holds that matters to coexistence.
type policyScan struct {
	includes []string
	// globalFlush is a `flush ruleset` outside comments and strings, which would remove every other owner's tables.
	globalFlush bool
	// invalid is an include Fastploy cannot follow, or a file that ends inside a string or a continued line.
	invalid bool
}

// scanPolicy reads nftables syntax as far as coexistence needs: words, comments, strings, `\` line continuations and
// what follows each `include`. A comment ends at its newline even after a `\`, as nft's own scanner ends it, so a flush
// on the next line is seen.
func scanPolicy(content string) policyScan {
	scanner := policyScanner{}
	for position := 0; position < len(content); position++ {
		c := content[position]
		if c == '\\' && !scanner.comment {
			// A continuation with nothing after it.
			if rest := content[position+1:]; rest == "" || rest == "\n" {
				scanner.invalid = true
				break
			}
			if content[position+1] == '\n' {
				position++
				continue
			}
		}
		if c == '\n' {
			scanner.endLine()
			continue
		}
		if !scanner.comment {
			scanner.read(c)
		}
	}
	scanner.endLine()
	scanner.invalid = scanner.invalid || scanner.pendingInclude || scanner.quoted
	return scanner.policyScan
}

// policyScanner is scanPolicy's state between characters: a comment ends at the end of its line, a string and the
// last word read do not.
type policyScanner struct {
	policyScan
	previous, word, value                    string
	pendingInclude, quoted, escaped, comment bool
}

func (s *policyScanner) token(next string) {
	if s.pendingInclude {
		s.invalid, s.pendingInclude = true, false
	}
	if s.previous == "flush" && next == "ruleset" {
		s.globalFlush = true
	}
	s.pendingInclude = next == "include"
	s.previous = next
}

func (s *policyScanner) endWord() {
	if s.word != "" {
		s.token(s.word)
		s.word = ""
	}
}

func (s *policyScanner) endLine() {
	s.endWord()
	s.comment = false
	if s.quoted && s.pendingInclude {
		s.invalid = true
	}
}

func (s *policyScanner) read(c byte) {
	if s.quoted {
		s.readQuoted(c)
		return
	}
	if isWordByte(c) {
		s.word += string(c)
		return
	}
	s.endWord()
	switch c {
	case '#':
		s.comment = true
	case '"':
		s.quoted, s.value = true, ""
	case ' ', '\t', '\r', '\f', '\v':
	default:
		s.invalid = s.invalid || s.pendingInclude
		s.pendingInclude, s.previous = false, ""
	}
}

func (s *policyScanner) readQuoted(c byte) {
	switch {
	case s.escaped:
		s.value += string(c)
		s.escaped = false
	case c == '\\':
		s.escaped = true
		s.invalid = s.invalid || s.pendingInclude
	case c == '"':
		s.quoted = false
		if s.pendingInclude {
			if includePath.MatchString(s.value) {
				s.includes = append(s.includes, s.value)
			} else {
				s.invalid = true
			}
			s.pendingInclude = false
		}
		s.previous = ""
	default:
		s.value += string(c)
	}
}

func isWordByte(c byte) bool {
	return c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '_'
}

// checkPolicy refuses a configuration that cannot coexist with Fastploy's table: a global flush in path or in any file
// it includes, or an include Fastploy cannot follow. An include glob that matches nothing is allowed, as nft allows it.
func checkPolicy(host hostpolicy.Host, path string, depth int) error {
	if depth > maxIncludeDepth {
		return fmt.Errorf("nftables include depth exceeds %d; inspect the include chain", maxIncludeDepth)
	}
	content, err := host.ReadFile(path)
	if err != nil {
		return err
	}
	scan := scanPolicy(string(content))
	if scan.globalFlush || scan.invalid {
		return fmt.Errorf("unsafe nftables policy in %s; remove global flushes and use literal absolute include paths or globs", path)
	}
	for _, pattern := range scan.includes {
		matches, err := host.Glob(pattern)
		if err != nil {
			return err
		}
		for _, match := range matches {
			if err := checkPolicy(host, match, depth+1); err != nil {
				return err
			}
		}
	}
	return nil
}

// errChangedSinceInstall stops a repair that finds the packaged configuration back after Fastploy had changed it.
var errChangedSinceInstall = errors.New(
	"nftables configuration changed since Fastploy installation; review it before repair")

// packagedFlush matches the packaged configuration's global flush line, the only line Fastploy removes.
var packagedFlush = regexp.MustCompile(`^[ \t]*flush[ \t]+ruleset[ \t]*;?[ \t]*$`)
