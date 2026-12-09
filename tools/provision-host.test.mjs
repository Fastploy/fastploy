import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { expect, test } from "vitest";

const script = path.resolve(import.meta.dirname, "provision-host.sh");

/** Runs the script with an ssh stand-in that records its arguments and what it would pipe to the host. */
async function provision(args, env = {}) {
    const bin = await fs.mkdtemp(path.join(os.tmpdir(), "fp-provision-"));
    await fs.writeFile(
        path.join(bin, "ssh"),
        `#!/usr/bin/env bash\nprintf '%s\\n' "$@" > "${bin}/args"\ncat > "${bin}/stdin"\n`,
        { mode: 0o755 },
    );
    try {
        const { stdout } = await promisify(execFile)("bash", [script, ...args], {
            env: { PATH: `${bin}:${process.env.PATH}`, ...env },
        });
        const read = (name) => fs.readFile(path.join(bin, name), "utf8");
        return { stdout, args: (await read("args")).trim().split("\n"), stdin: await read("stdin") };
    } finally {
        await fs.rm(bin, { recursive: true, force: true });
    }
}

test("pipes the Tailscale name and auth key ahead of host-setup, never as arguments", async () => {
    const run = await provision(["--name", "control-plane-2", "ubuntu@203.0.113.7"], {
        TAILSCALE_AUTH_KEY: "tskey-auth-secret",
    });
    expect(run.args).toEqual(["-o", "StrictHostKeyChecking=accept-new", "ubuntu@203.0.113.7", "sudo bash -s"]);
    const [first, second, ...rest] = run.stdin.split("\n");
    expect(first).toBe("export TAILSCALE_HOSTNAME=control-plane-2");
    expect(second).toBe("export TAILSCALE_AUTH_KEY=tskey-auth-secret");
    expect(rest.join("\n")).toBe(await fs.readFile(path.resolve(script, "../../deploy/host-setup.sh"), "utf8"));
    expect(run.stdout).toContain("gh variable set DEPLOY_HOST --body control-plane-2");
});

test("sends host-setup alone without a name or key", async () => {
    const run = await provision(["root@203.0.113.7"]);
    expect(run.stdin.startsWith("#!/usr/bin/env bash")).toBe(true);
});

test.each([[[]], [["203.0.113.7"]], [["--name", "Bad Name", "root@203.0.113.7"]], [["root@host;reboot"]]])(
    "rejects %j before connecting",
    async (args) => {
        await expect(provision(args)).rejects.toThrow(/Usage/);
    },
);
