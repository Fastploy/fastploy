import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { signReleaseFile } from "./release-signing.mjs";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const skillSource = path.join(projectRoot, "src", "cli", "skills", "fastploy");
const CANONICAL_ORIGIN = "https://app.fastploy.com";

/** The install script, served at /cli/install.sh. It verifies the tarball's checksum before npm sees it. */
export const installScript = `#!/bin/sh
# Installs the Fastploy CLI: curl -fsSL ${CANONICAL_ORIGIN}/cli/install.sh | sh
set -eu
ORIGIN="\${FASTPLOY_URL:-${CANONICAL_ORIGIN}}"
fail() { printf 'Fastploy CLI install failed: %s\\n' "$*" >&2; exit 1; }
case "$ORIGIN" in
  http://localhost:*|http://127.0.0.1:*) PROTO='=http,https' ;;
  *) PROTO='=https' ;;
esac
command -v node >/dev/null 2>&1 || fail "Node.js 22.12 or later is required: https://nodejs.org"
command -v npm >/dev/null 2>&1 || fail "npm is required; it ships with Node.js."
node -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 22 || (a === 22 && b >= 12) ? 0 : 1)' \\
  || fail "Node.js 22.12 or later is required; this is $(node --version)."
DIR="$(mktemp -d)"
trap 'rm -rf "$DIR"' EXIT HUP INT TERM
curl --proto "$PROTO" --tlsv1.2 -fsSL "$ORIGIN/cli/latest.json" -o "$DIR/latest.json" || fail "could not read $ORIGIN/cli/latest.json"
FILE="$(node -e '
const release = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
const file = \`fastploy-\${release.version}-\${release.sha256}.tgz\`;
if (!/^\\d+\\.\\d+\\.\\d+$/.test(release.version) || !/^[a-f0-9]{64}$/.test(release.sha256) || release.file !== file) process.exit(1);
console.log(file);
' "$DIR/latest.json")" || fail "the release manifest is invalid"
curl --proto "$PROTO" --tlsv1.2 -fsSL "$ORIGIN/cli/$FILE" -o "$DIR/$FILE" || fail "could not download $FILE"
node -e '
const [file, name] = process.argv.slice(1);
const hash = require("node:crypto").createHash("sha256").update(require("node:fs").readFileSync(file)).digest("hex");
process.exit(name.includes(hash) ? 0 : 1);
' "$DIR/$FILE" "$FILE" || fail "the download does not match its checksum"
# One directory whatever Node version is active, rather than npm's global folder, which each Node version has.
HOME_DIR="\${FASTPLOY_HOME:-$HOME/.fastploy}"
npm install --global --prefix "$HOME_DIR" --ignore-scripts --no-audit --no-fund "$DIR/$FILE" >&2 \\
  || fail "npm could not install it into $HOME_DIR."
FASTPLOY="$HOME_DIR/bin/fastploy"
# Removes copies earlier installs left in Node's global folders and puts $HOME_DIR/bin on PATH.
FASTPLOY_URL="$ORIGIN" FASTPLOY_HOME="$HOME_DIR" "$FASTPLOY" update >&2 || printf 'Finish later with: fastploy update\\n' >&2
if [ -z "\${FASTPLOY_NO_SKILL:-}" ]; then
  FASTPLOY_URL="$ORIGIN" "$FASTPLOY" skill install --agent auto || printf 'Install the agent skill later with: fastploy skill install\\n' >&2
fi
printf 'Installed %s in %s. Next: fastploy login\\n' "$("$FASTPLOY" --version)" "$HOME_DIR/bin"
`;

const docsPages = JSON.parse(
    readFileSync(path.join(projectRoot, "src", "web", "pages", "docs", "docs-pages.json"), "utf8"),
);

/** Moves every heading outside code blocks one level down, to nest a document under another. */
function demote(markdown) {
    let fenced = false;
    return markdown
        .split("\n")
        .map((line) => {
            if (line.startsWith("```")) fenced = !fenced;
            return !fenced && /^#{1,5} /.test(line) ? `#${line}` : line;
        })
        .join("\n");
}

/**
 * The skill for agents that read it on the web, at /skill.md and in /llms.txt, where its `references/` files are
 * not next to it: they point at the docs pages with the same content.
 */
function standaloneSkill(skill) {
    return skill
        .replaceAll("`references/file.md`", `[fastploy.yaml keys](${CANONICAL_ORIGIN}/docs/fastploy-yaml-reference.md)`)
        .replaceAll("`references/secrets.md`", `[Variables and secrets](${CANONICAL_ORIGIN}/docs/secrets.md)`);
}

/** The index agents start from: what Fastploy is, every docs page as Markdown, the skill and the file keys. */
export function llmsText(skill, reference) {
    const body = skill.replace(/^---\n[\s\S]*?\n---\n/, "");
    return [
        "# Fastploy",
        "",
        "> Fastploy runs applications on the customer's own Servers and operates everything underneath them. An application is declared in fastploy.yaml in its GitHub repository and deployed with the fastploy CLI, by a person or a coding agent.",
        "",
        `Install the CLI with \`curl -fsSL ${CANONICAL_ORIGIN}/cli/install.sh | sh\`, then run \`fastploy doctor --json\`. The JSON Schema of fastploy.yaml is ${CANONICAL_ORIGIN}/schema/v1.json.`,
        "",
        "## Docs",
        "",
        ...docsPages.map(
            ({ slug, title, description }) => `- [${title}](${CANONICAL_ORIGIN}/docs/${slug}.md): ${description}`,
        ),
        "",
        demote(body.trim()).replace(/^## Fastploy$/m, "## The agent workflow"),
        "",
        demote(reference.trim()),
        "",
    ].join("\n");
}

/**
 * Builds the CLI package with the platform's version, and the public files the control plane serves:
 * /cli/latest.json, its signature /cli/latest.json.sig when RELEASE_SIGNING_KEY_FILE holds the release key,
 * /cli/fastploy-VERSION-SHA256.tgz, /cli/install.sh, /schema/v1.json, /skill.md, /llms.txt.
 */
export async function buildCli({ out = path.join(projectRoot, "public") } = {}) {
    const { version, optionalDependencies } = JSON.parse(readFileSync(path.join(projectRoot, "package.json"), "utf8"));
    const staging = mkdtempSync(path.join(tmpdir(), "fastploy-cli-"));
    try {
        const pkg = path.join(staging, "package");
        await build({
            entryPoints: [path.join(projectRoot, "src", "cli", "bin.ts")],
            outfile: path.join(pkg, "fastploy.mjs"),
            bundle: true,
            platform: "node",
            format: "esm",
            target: "node22",
            tsconfig: path.join(projectRoot, "tsconfig.json"),
            external: ["@napi-rs/keyring"],
            define: { "process.env.FASTPLOY_CLI_VERSION": JSON.stringify(version) },
            banner: {
                js: '#!/usr/bin/env node\nimport { createRequire as __createRequire } from "node:module";\nconst require = __createRequire(import.meta.url);',
            },
            legalComments: "none",
            logLevel: "warning",
        });
        cpSync(skillSource, path.join(pkg, "skills", "fastploy"), { recursive: true });
        cpSync(path.join(projectRoot, "LICENSE.md"), path.join(pkg, "LICENSE.md"));
        writeFileSync(
            path.join(pkg, "package.json"),
            `${JSON.stringify(
                {
                    name: "fastploy",
                    version,
                    description: "Deploy applications to Fastploy from fastploy.yaml",
                    type: "module",
                    bin: { fastploy: "fastploy.mjs" },
                    engines: { node: ">=22.12.0" },
                    dependencies: { "@napi-rs/keyring": optionalDependencies["@napi-rs/keyring"] },
                    license: "FSL-1.1-ALv2",
                    homepage: CANONICAL_ORIGIN,
                },
                null,
                2,
            )}\n`,
        );
        const cliDir = path.join(out, "cli");
        rmSync(cliDir, { recursive: true, force: true });
        mkdirSync(cliDir, { recursive: true });
        const packed = path.join(staging, "fastploy.tgz");
        execFileSync("tar", ["-czf", packed, "-C", staging, "package"]);
        const sha256 = createHash("sha256").update(readFileSync(packed)).digest("hex");
        const file = `fastploy-${version}-${sha256}.tgz`;
        renameSync(packed, path.join(cliDir, file));
        writeFileSync(path.join(cliDir, "latest.json"), `${JSON.stringify({ version, sha256, file })}\n`);
        // fastploy update and the deploy action install only a release whose latest.json.sig verifies.
        await signReleaseFile(path.join(cliDir, "latest.json"), {
            keyFile: process.env.RELEASE_SIGNING_KEY_FILE,
            repository: projectRoot,
        });
        writeFileSync(path.join(cliDir, "install.sh"), installScript, { mode: 0o755 });

        const cli = (...args) =>
            execFileSync(process.execPath, [path.join(pkg, "fastploy.mjs"), ...args, "--url", CANONICAL_ORIGIN], {
                encoding: "utf8",
                env: { ...process.env, FASTPLOY_NO_UPDATE_CHECK: "1" },
            });
        mkdirSync(path.join(out, "schema"), { recursive: true });
        writeFileSync(path.join(out, "schema", "v1.json"), cli("schema", "--json"));
        const skill = standaloneSkill(readFileSync(path.join(skillSource, "SKILL.md"), "utf8"));
        writeFileSync(path.join(out, "skill.md"), skill);
        writeFileSync(path.join(out, "llms.txt"), llmsText(skill, cli("schema", "--markdown")));
        return { version, sha256, file, files: readdirSync(cliDir) };
    } finally {
        rmSync(staging, { recursive: true, force: true });
    }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    const out = process.argv.includes("--out")
        ? path.resolve(process.argv[process.argv.indexOf("--out") + 1])
        : undefined;
    const result = await buildCli({ out });
    console.log(`Built Fastploy CLI ${result.version} (${result.file}).`);
}
