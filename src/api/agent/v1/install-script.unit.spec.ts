import { type SpawnSyncReturns, spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, type KeyObject, sign } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { installScript, installScriptHandler, RELEASE_PUBLIC_KEYS } from "./install-script";

const CODE = "FP-ABCD-EFGH-JKLM-NPQR";
/** `-rawin` needs OpenSSL 3; macOS's own openssl is LibreSSL, so a Homebrew OpenSSL 3 goes first where there is one. */
const OPENSSL_3 = ["/opt/homebrew/opt/openssl@3/bin", "/usr/local/opt/openssl@3/bin"].filter(existsSync);

const FAKES = {
    id: 'echo "$FAKE_UID"',
    uname: 'echo "$FAKE_ARCH"',
    curl: `printf '%s\\n' "$*" >>"$LOG/curl"
out=""; header=""; url=""
while [ $# -gt 0 ]; do
	case $1 in -o) out=$2; shift ;; -H) header=$2; shift ;; -w) shift ;; *) url=$1 ;; esac
	shift
done
cp -p "\${header#@}" "$LOG/header"
if cp "$FILES/\${url##*/}" "$out" 2>/dev/null; then printf 200; else printf '%s' "\${FAKE_STATUS:-404}"; fi`,
    install: 'cp "$7" "$8" && chmod 0755 "$8" && echo "$*" >"$LOG/install"',
    mv: 'echo "$*" >>"$LOG/mv" && exec /bin/mv "$@"',
};

const recordingAgent = (architecture: string) =>
    `#!/bin/sh\n# ${architecture}\nprintf '%s\\n' "$@" >"$LOG/agent"\necho "\${FASTPLOY_SETUP_CODE-}" >"$LOG/agent-code"\n`;

const publicKeyOf = (key: KeyObject) =>
    Buffer.from(key.export({ format: "jwk" }).x ?? "", "base64url").toString("base64");

let root: string;
beforeEach(async () => {
    vi.stubEnv("FP_PLATFORM_DOMAIN", "fastploy.test");
    root = await mkdtemp(path.join(os.tmpdir(), "fastploy-install-sh-"));
});
afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
});

async function serveRelease(options: { signer?: KeyObject; tamper?: boolean } = {}) {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const files = path.join(root, "files");
    await mkdir(files);
    const artifacts: Record<string, unknown> = {};
    for (const architecture of ["amd64", "arm64"]) {
        const name = `fastploy-agent-linux-${architecture}`;
        const agent = recordingAgent(architecture);
        await writeFile(path.join(files, name), options.tamper ? `${agent}# changed\n` : agent);
        const sha256 = createHash("sha256").update(agent).digest("hex");
        artifacts[name] = { component: "compute", architecture, version: "0.9.0", sha256, size: agent.length };
    }
    const release = Buffer.from(`${JSON.stringify({ version: "1.0.0", artifacts }, null, 4)}\n`);
    await writeFile(path.join(files, "release.json"), release);
    const signature = sign(null, release, options.signer ?? privateKey).toString("base64");
    await writeFile(path.join(files, "release.json.sig"), `${signature}\n`);
    return { files, trustedKey: publicKeyOf(publicKey) };
}

async function serveNothing() {
    const files = path.join(root, "files");
    await mkdir(files);
    return { files, trustedKey: RELEASE_PUBLIC_KEYS.join(" ") };
}

async function machineFolders({ installed = false, keys = false, enrolled = false }) {
    const bin = path.join(root, "bin");
    const [log, temporary] = [path.join(root, "log"), path.join(root, "tmp")];
    await Promise.all([mkdir(bin), mkdir(log), mkdir(temporary)]);
    for (const [name, body] of Object.entries(FAKES)) {
        await writeFile(path.join(bin, name), `#!/bin/sh\n${body}\n`);
        await chmod(path.join(bin, name), 0o755);
    }
    const agentPath = path.join(root, "fastploy-agent");
    const identity = path.join(root, "identity");
    if (installed) await writeFile(agentPath, recordingAgent("installed before"), { mode: 0o755 });
    if (keys || enrolled) {
        await mkdir(identity);
        await writeFile(path.join(identity, "ed25519.key"), "");
    }
    if (enrolled) await writeFile(path.join(identity, "server.json"), "{}");
    return { bin, log, temporary, agentPath, identity };
}

async function outcomeOf(
    result: SpawnSyncReturns<string>,
    { log, temporary, agentPath }: Awaited<ReturnType<typeof machineFolders>>,
) {
    const read = (name: string) => readFile(path.join(log, name), "utf8").catch(() => undefined);
    return {
        status: result.status,
        stdout: result.stdout,
        stderr: result.stderr,
        curl: (await read("curl"))?.trim().split("\n") ?? [],
        header: existsSync(path.join(log, "header")) ? await stat(path.join(log, "header")) : undefined,
        headerText: await read("header"),
        agent: (await read("agent"))?.trim().split("\n"),
        agentCode: (await read("agent-code"))?.trim(),
        installed: existsSync(agentPath) ? await readFile(agentPath, "utf8") : undefined,
        renamed: (await read("mv"))?.trim(),
        folder: await readdir(root),
        leftovers: await readdir(temporary),
    };
}

async function run(
    args: string[],
    served: { files: string; trustedKey: string },
    {
        machine = {},
        ...before
    }: { machine?: Record<string, string>; installed?: boolean; keys?: boolean; enrolled?: boolean } = {},
) {
    const folders = await machineFolders(before);
    const script = installScript()
        .replace(RELEASE_PUBLIC_KEYS.join(" "), served.trustedKey)
        .replaceAll("/usr/local/bin/fastploy-agent", folders.agentPath)
        .replaceAll("/var/lib/fastploy/identity", folders.identity);
    const result = spawnSync("sh", ["-s", "--", ...args], {
        input: script,
        encoding: "utf8",
        env: {
            ...process.env,
            PATH: [folders.bin, ...OPENSSL_3, process.env.PATH].join(":"),
            TMPDIR: folders.temporary,
            LOG: folders.log,
            FILES: served.files,
            FAKE_UID: "0",
            FAKE_ARCH: "x86_64",
            FASTPLOY_SETUP_CODE: CODE,
            ...machine,
        },
    });
    return outcomeOf(result, folders);
}

describe("install.sh", () => {
    it("is POSIX sh under 100 lines that embeds exactly the trusted keys and the agents URL", () => {
        const script = installScript();

        expect(script.split("\n").length - 1).toBeLessThan(100);
        expect(spawnSync("sh", ["-n"], { input: script }).status).toBe(0);
        expect(script.match(/(?<![A-Za-z0-9+/])[A-Za-z0-9+/]{43}=/g)).toEqual(RELEASE_PUBLIC_KEYS);
        expect(script).toContain(`RELEASE_KEYS="${RELEASE_PUBLIC_KEYS.join(" ")}"`);
        expect(script).toContain('AGENTS_URL="https://agents.fastploy.test"');
        expect(script).toContain('-H "@$WORK/authorization"');
        expect(script).toContain('FASTPLOY_SETUP_CODE="$CODE" exec "$AGENT" install --agents-url "$AGENTS_URL" "$@"');
        // The code must never be an argument, where ps would show it.
        expect(script).toContain('\tIFS= read -r CODE </dev/tty || fail "no setup code was pasted."');
        expect(script.match(/^.*"\$CODE".*$/gm)).toEqual([
            'if [ -z "$CODE" ]; then',
            `CODE=$(printf '%s' "$CODE" | tr -d ' \\t\\r')`,
            `printf 'Authorization: Bearer %s\\n' "$CODE" >"$WORK/authorization"`,
            '\tFASTPLOY_SETUP_CODE="$CODE" exec "$AGENT" install --agents-url "$AGENTS_URL" "$@"',
        ]);
    });

    it("is served as a shell script no proxy keeps", async () => {
        const response = await installScriptHandler();

        expect(response.headers.get("content-type")).toBe("text/x-shellscript; charset=utf-8");
        expect(response.headers.get("cache-control")).toBe("no-store");
        expect(await response.text()).toBe(installScript());
    });

    it("installs the Agent the release signed and runs `fastploy-agent install` with the code in its environment", async () => {
        const result = await run(["--volume-device", "/dev/sdb"], await serveRelease());

        expect([result.status, result.stderr]).toEqual([0, ""]);
        expect(result.installed).toContain("# amd64");
        expect(result.agent).toEqual([
            "install",
            "--agents-url",
            "https://agents.fastploy.test",
            "--volume-device",
            "/dev/sdb",
        ]);
        expect(result.agentCode).toBe(CODE);
        const url = "https://agents.fastploy.test/v1/install";
        expect(result.curl.map((call) => call.split(" ").at(-1))).toEqual([
            `${url}/release.json`,
            `${url}/release.json.sig`,
            `${url}/fastploy-agent-linux-amd64`,
        ]);
        for (const call of result.curl) {
            expect(call).toMatch(
                /^--proto =https --tlsv1\.2 -sS --retry 3 --retry-connrefused -w %\{http_code\} -H @\S+\/authorization /,
            );
            expect(call).not.toContain(CODE);
        }
        expect(result.headerText).toBe(`Authorization: Bearer ${CODE}\n`);
        expect((result.header?.mode ?? 0) & 0o777).toBe(0o600);
        expect(result.leftovers).toEqual([]);
    });

    it("renames the new Agent into place, never writing over the one a running Agent started from", async () => {
        const result = await run([], await serveRelease(), { installed: true });

        const agentPath = path.join(root, "fastploy-agent");
        const staged = path.join(root, ".fastploy-agent.new");
        expect(result.status).toBe(0);
        expect(result.renamed).toBe(`-f ${staged} ${agentPath}`);
        expect(result.installed).toContain("# amd64");
        expect(result.folder).not.toContain(".fastploy-agent.new");
    });

    it("takes the setup code from the terminal or FASTPLOY_SETUP_CODE, never from its arguments", async () => {
        const served = await serveRelease();
        const cases: [string[], Record<string, string>, string][] = [
            [["--code", CODE], {}, "paste the setup code when asked, or set FASTPLOY_SETUP_CODE."],
            [[`--code=${CODE}`], {}, "paste the setup code when asked, or set FASTPLOY_SETUP_CODE."],
            // No terminal to paste it on, as under spawnSync, and none in the environment.
            [
                [],
                { FASTPLOY_SETUP_CODE: "" },
                "run this in a terminal to paste the setup code, or set FASTPLOY_SETUP_CODE.",
            ],
            [[], { FASTPLOY_SETUP_CODE: "ABCD-EFGH" }, "paste the setup code Fastploy shows, which starts with FP-."],
        ];
        for (const [args, machine, message] of cases) {
            for (const folder of ["bin", "log", "tmp"])
                await rm(path.join(root, folder), { recursive: true, force: true });
            const result = await run(args, served, { machine });
            expect([result.status, result.stderr], message).toEqual([1, expect.stringContaining(message)]);
            expect([result.curl, result.agent]).toEqual([[], undefined]);
        }
        for (const folder of ["bin", "log", "tmp"]) await rm(path.join(root, folder), { recursive: true, force: true });
        const pasted = await run([], served, { machine: { FASTPLOY_SETUP_CODE: ` ${CODE}\r` } });
        expect([pasted.status, pasted.agentCode]).toEqual([0, CODE]);
    });

    it("says the control plane is unavailable for any refusal but 404, and never runs an installed Agent then", async () => {
        for (const status of ["429", "503", "000"]) {
            for (const folder of ["bin", "log", "tmp", "fastploy-agent", "identity", "files"]) {
                await rm(path.join(root, folder), { recursive: true, force: true });
            }
            const result = await run([], await serveNothing(), {
                installed: true,
                keys: true,
                machine: { FAKE_STATUS: status },
            });
            expect([result.status, result.agent], status).toEqual([1, undefined]);
            expect(result.stderr).toContain(
                `could not download release.json from https://agents.fastploy.test (HTTP ${status}). Try again in a few minutes.`,
            );
        }
    });

    it("downloads the arm64 Agent on aarch64", async () => {
        const result = await run(["--repair"], await serveRelease(), {
            machine: { FAKE_ARCH: "aarch64" },
        });

        expect(result.status).toBe(0);
        expect(result.installed).toContain("# arm64");
        expect(result.curl.at(-1)).toMatch(/\/fastploy-agent-linux-arm64$/);
        expect(result.agent).toEqual(["install", "--agents-url", "https://agents.fastploy.test", "--repair"]);
        expect(result.agentCode).toBe(CODE);
    });

    it("runs the installed Agent's install again on a Server that enrolled, whose setup code is spent", async () => {
        const result = await run(["--volume-device", "/dev/sdb"], await serveNothing(), {
            installed: true,
            enrolled: true,
        });

        expect([result.status, result.stderr]).toEqual([0, ""]);
        expect(result.stdout).toBe(
            "This Server already has its Fastploy identity: running its Agent's install again.\n",
        );
        expect(result.curl).toHaveLength(1);
        expect(result.installed).toContain("# installed before");
        expect(result.agent).toEqual([
            "install",
            "--agents-url",
            "https://agents.fastploy.test",
            "--volume-device",
            "/dev/sdb",
        ]);
        expect(result.agentCode).toBe(CODE);
        expect(result.leftovers).toEqual([]);
    });

    it("runs the installed Agent's install again with the spent code when the enrollment's answer was lost", async () => {
        // The keys enrolled but server.json was never written: the Agent retries with the same keys and code.
        const result = await run([], await serveNothing(), { installed: true, keys: true });

        expect([result.status, result.stderr]).toEqual([0, ""]);
        expect(result.installed).toContain("# installed before");
        expect(result.agent).toEqual(["install", "--agents-url", "https://agents.fastploy.test"]);
        expect(result.agentCode).toBe(CODE);
    });

    it("fails when the setup code is refused to a Server that has no Agent or no identity", async () => {
        for (const state of [{ installed: true }, { keys: true }, {}]) {
            for (const folder of ["bin", "log", "tmp", "files", "fastploy-agent", "identity"]) {
                await rm(path.join(root, folder), { recursive: true, force: true });
            }
            const result = await run([], await serveNothing(), state);

            expect([result.status, result.agent], JSON.stringify(state)).toEqual([1, undefined]);
            expect(result.stderr).toContain(
                "the setup code is invalid, expired or already used: copy a new one from Add Server in Fastploy.",
            );
        }
    });

    it("lets curl retry a failure on the way, never a refused setup code's 404", async () => {
        const result = await run([], await serveNothing());

        expect(result.curl).toHaveLength(1);
        expect(result.curl[0]).toContain("--retry 3");
        expect(result.curl[0]).not.toMatch(/ -f/);
        expect(result.curl[0]).not.toContain("--retry-all-errors");
    });

    it("refuses a release another key signed, before it downloads the Agent", async () => {
        const result = await run([], await serveRelease({ signer: generateKeyPairSync("ed25519").privateKey }));

        expect(result.status).toBe(1);
        expect(result.stderr).toContain("the release's signature does not verify, so this Server refused it.");
        expect(result.curl).toHaveLength(2);
        expect([result.installed, result.agent, result.leftovers]).toEqual([undefined, undefined, []]);
    });

    it("refuses an Agent whose SHA-256 differs from the signed release's", async () => {
        const result = await run([], await serveRelease({ tamper: true }));

        expect(result.status).toBe(1);
        expect(result.stderr).toContain("fastploy-agent-linux-amd64 does not match the release's SHA-256");
        expect([result.installed, result.agent]).toEqual([undefined, undefined]);
    });

    it("refuses to start without a setup code, as another user than root, or on another architecture", async () => {
        const served = await serveRelease();
        const cases: [string[], Record<string, string>, string][] = [
            [
                [],
                { FASTPLOY_SETUP_CODE: "FP-ABCD;reboot" },
                "the setup code may hold only letters, digits and hyphens.",
            ],
            [[], { FAKE_UID: "1000" }, "run this script as root"],
            [[], { FAKE_ARCH: "riscv64" }, "the architecture riscv64 is not supported"],
        ];
        for (const [args, machine, message] of cases) {
            await rm(path.join(root, "bin"), { recursive: true, force: true });
            await rm(path.join(root, "log"), { recursive: true, force: true });
            await rm(path.join(root, "tmp"), { recursive: true, force: true });
            const result = await run(args, served, { machine });
            expect([result.status, result.stderr], message).toEqual([1, expect.stringContaining(message)]);
            expect(result.curl).toEqual([]);
        }
    });
});
