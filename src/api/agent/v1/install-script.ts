import { agentsHost } from "@/server/compute/agent-request.service";

/** Must equal publicKeys in agent/internal/release/release.go, which tools/release-signing.test.mjs checks. */
export const RELEASE_PUBLIC_KEYS = ["bUPl3sHdoOQ+N1E5U05o+x0Gv3RbriNUUFtWvpIks9M="];

/**
 * The setup code is never on a command line, where `ps` would show it. POSIX sh, under 100 lines, so a person can read
 * it.
 */
export function installScript() {
    const agentsUrl = `https://${agentsHost()}`;
    return `#!/bin/sh
# Fastploy's Server installer, served by the control plane at ${agentsUrl}/install.sh.
# It checks the signature of the release it downloads against Fastploy's release keys below and the Agent's SHA-256
# against that release, then runs \`fastploy-agent install\` with this script's arguments. It comes from the control
# plane, so a first install trusts it (ADR 0025). To check it against GitHub instead, save it, compare RELEASE_KEYS
# with publicKeys in agent/internal/release/release.go at the release's tag of github.com/Fastploy/fastploy, read the
# rest, then run: sudo sh install.sh, and paste the setup code when it asks.
set -eu
umask 077

AGENTS_URL="${agentsUrl}"
RELEASE_KEYS="${RELEASE_PUBLIC_KEYS.join(" ")}"
KEY_HEADER="MCowBQYDK2VwAyEA" # Ed25519's 12-byte DER key header: a raw key after it makes a key openssl reads
AGENT=/usr/local/bin/fastploy-agent

fail() { echo "Fastploy install: $*" >&2; exit 1; }
[ "$(id -u)" = 0 ] || fail "run this script as root, for example with sudo."
case "$(uname -m)" in
x86_64) ARCH=amd64 ;;
aarch64) ARCH=arm64 ;;
*) fail "the architecture $(uname -m) is not supported: Fastploy runs on x86_64 and aarch64." ;;
esac

# The setup code never goes on a command line, where ps shows it: it is pasted on the terminal or set in the
# environment, written to a header file only root reads, and handed to the Agent in its environment.
for argument; do
	case $argument in --code | --code=*) fail "paste the setup code when asked, or set FASTPLOY_SETUP_CODE." ;; esac
done
CODE=\${FASTPLOY_SETUP_CODE-}
if [ -z "$CODE" ]; then
	{ printf 'Paste the setup code from Fastploy: ' >/dev/tty; } 2>/dev/null ||
		fail "run this in a terminal to paste the setup code, or set FASTPLOY_SETUP_CODE."
	IFS= read -r CODE </dev/tty || fail "no setup code was pasted."
fi
CODE=$(printf '%s' "$CODE" | tr -d ' \\t\\r')
case $CODE in FP-*) ;; *) fail "paste the setup code Fastploy shows, which starts with FP-." ;; esac
case $CODE in *[!A-Za-z0-9-]*) fail "the setup code may hold only letters, digits and hyphens." ;; esac

for tool in curl openssl sha256sum base64; do
	command -v "$tool" >/dev/null 2>&1 || fail "$tool is missing. Install it, then run this again."
done
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
trap 'exit 1' HUP INT TERM
printf 'Authorization: Bearer %s\\n' "$CODE" >"$WORK/authorization"

# Prints the HTTP status, 000 when there was none. curl retries a timeout, 408, 429 and 5xx on the way.
download() {
	curl --proto '=https' --tlsv1.2 -sS --retry 3 --retry-connrefused -w '%{http_code}' -H "@$WORK/authorization" \\
		-o "$WORK/$1" "$AGENTS_URL/v1/install/$1" || true
}
unavailable() { fail "could not download $1 from $AGENTS_URL (HTTP $2). Try again in a few minutes."; }
get() { status=$(download "$1") && [ "$status" = 200 ] || unavailable "$1" "$status"; }
run_agent() {
	rm -rf "$WORK" && trap - EXIT
	FASTPLOY_SETUP_CODE="$CODE" exec "$AGENT" install --agents-url "$AGENTS_URL" "$@"
}
# Succeeds when one of RELEASE_KEYS signed release.json.
verify_release() {
	base64 -d <"$WORK/release.json.sig" >"$WORK/signature" 2>/dev/null || return 1
	for key in $RELEASE_KEYS; do
		printf '%s%s' "$KEY_HEADER" "$key" | base64 -d >"$WORK/key.der" 2>/dev/null || continue
		openssl pkeyutl -verify -pubin -keyform DER -inkey "$WORK/key.der" -rawin -in "$WORK/release.json" \\
			-sigfile "$WORK/signature" >/dev/null 2>&1 && return 0
	done
	return 1
}

# A spent setup code gets no release (404): a Server with its keys reinstalls, enrolling them again.
status=$(download release.json)
if [ "$status" = 404 ]; then
	[ -x "$AGENT" ] && [ -f /var/lib/fastploy/identity/ed25519.key ] ||
		fail "the setup code is invalid, expired or already used: copy a new one from Add Server in Fastploy."
	echo "This Server already has its Fastploy identity: running its Agent's install again."
	run_agent "$@"
fi
[ "$status" = 200 ] || unavailable release.json "$status"
get release.json.sig
verify_release || fail "the release's signature does not verify, so this Server refused it."
BINARY="fastploy-agent-linux-$ARCH"
SHA=$(sed -n "/\\"$BINARY\\": {/,/}/s/^ *\\"sha256\\": \\"\\([0-9a-f]\\{64\\}\\)\\".*/\\1/p" "$WORK/release.json" | head -n 1)
[ -n "$SHA" ] || fail "the release names no $BINARY."
get "$BINARY"
ACTUAL=$(sha256sum "$WORK/$BINARY")
[ "\${ACTUAL%% *}" = "$SHA" ] || fail "$BINARY does not match the release's SHA-256, so this Server refused it."
# Renamed into place, never written over: a running Agent keeps its own file, and nothing half-written is ever run.
NEW="\${AGENT%/*}/.fastploy-agent.new"
install -o root -g root -m 0755 "$WORK/$BINARY" "$NEW"
mv -f "$NEW" "$AGENT"
run_agent "$@"
`;
}

/** No proxy keeps it, so a key rotation reaches the next install. */
export async function installScriptHandler(): Promise<Response> {
    return new Response(installScript(), {
        headers: { "content-type": "text/x-shellscript; charset=utf-8", "cache-control": "no-store" },
    });
}
