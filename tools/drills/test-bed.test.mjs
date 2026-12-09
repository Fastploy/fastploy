import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { commandLine } from "./host.mjs";

const script = path.resolve(import.meta.dirname, "test-bed.sh");
const exec = promisify(execFile);

describe("test-bed.sh arguments", () => {
    it.each([[[]], [["install"]], [["clean", "--now"]], [["setup", "--reboot"]], [["check", "extra"]]])(
        "refuses %j with its usage before touching anything",
        async (args) => {
            const error = await exec("bash", [script, ...args]).catch((caught) => caught);
            expect(error.code).toBe(2);
            expect(error.stderr).toContain("Usage: test-bed.sh setup | clean [--reboot] | check | runner | ci");
        },
    );

    it("refuses ci anywhere but a GitHub-hosted Actions VM", async () => {
        const bin = await fs.mkdtemp(path.join(os.tmpdir(), "fp-test-bed-"));
        await fs.writeFile(path.join(bin, "id"), "#!/bin/sh\necho 0\n", { mode: 0o755 });
        try {
            const error = await exec("bash", [script, "ci"], {
                env: { PATH: `${bin}:${process.env.PATH}`, GITHUB_ACTIONS: "true", RUNNER_ENVIRONMENT: "self-hosted" },
            }).catch((caught) => caught);
            expect(error.code).toBe(1);
            expect(error.stderr).toContain("test-bed: ci runs only on a GitHub-hosted Actions VM");
        } finally {
            await fs.rm(bin, { recursive: true, force: true });
        }
    });

    it("refuses to run without root", async () => {
        const bin = await fs.mkdtemp(path.join(os.tmpdir(), "fp-test-bed-"));
        await fs.writeFile(path.join(bin, "id"), "#!/bin/sh\necho 1000\n", { mode: 0o755 });
        try {
            const error = await exec("bash", [script, "setup"], { env: { PATH: `${bin}:${process.env.PATH}` } }).catch(
                (caught) => caught,
            );
            expect(error.code).toBe(1);
            expect(error.stderr).toContain("test-bed: run as root.");
        } finally {
            await fs.rm(bin, { recursive: true, force: true });
        }
    });
});

/** The root helper test-bed.sh installs, run with stand-ins for losetup and lvchange that print what they got. */
async function asRoot(args) {
    const source = await fs.readFile(script, "utf8");
    const start = source.indexOf("\n", source.indexOf("<<'HELPER'")) + 1;
    const helper = source.slice(start, source.indexOf("\nHELPER\n", start));
    const bin = await fs.mkdtemp(path.join(os.tmpdir(), "fp-as-root-"));
    for (const tool of ["losetup", "lvchange"]) {
        await fs.writeFile(path.join(bin, tool), `#!/bin/sh\necho ${tool} "$@"\n`, { mode: 0o755 });
    }
    await fs.writeFile(path.join(bin, "as-root"), helper, { mode: 0o755 });
    try {
        return await exec(path.join(bin, "as-root"), args, { env: { PATH: `${bin}:/usr/bin:/bin` } });
    } finally {
        await fs.rm(bin, { recursive: true, force: true });
    }
}

describe("test-bed.sh root helper", () => {
    it.each([
        [
            ["losetup", "--json", "--list", "--output", "NAME,MAJ:MIN,BACK-MAJ:MIN,BACK-FILE"],
            "losetup --json --list --output NAME,MAJ:MIN,BACK-MAJ:MIN,BACK-FILE",
        ],
        [["losetup", "--detach", "/dev/loop12"], "losetup --detach /dev/loop12"],
        [
            ["lvchange", "--activate", "y", "--ignoreactivationskip", "drill/custom_default_h1--dev.block"],
            "lvchange --activate y --ignoreactivationskip drill/custom_default_h1--dev.block",
        ],
    ])("runs %j", async (args, expected) => {
        expect((await asRoot(args)).stdout.trim()).toBe(expected);
    });

    it.each([
        [["losetup", "--detach", "/dev/sda1"]],
        [["losetup", "--detach", "/dev/loop1", "/dev/loop2"]],
        [["losetup", "--detach-all"]],
        [["losetup", "--find", "--show", "/etc/shadow"]],
        [["lvchange", "--activate", "y", "--ignoreactivationskip", "ubuntu-vg/root"]],
        [["lvchange", "--activate", "y", "--ignoreactivationskip", "drill/a;reboot"]],
        [["sh", "-c", "id"]],
    ])("refuses %j", async (args) => {
        const error = await asRoot(args).catch((caught) => caught);
        expect(error.code).toBe(1);
        expect(error.stderr).toContain("as-root: not allowed");
    });

    it("is what the drill tools call when they are not root", () => {
        expect(commandLine("losetup", ["--detach", "/dev/loop3"], { root: true, uid: 1001 })).toEqual([
            "sudo",
            ["-n", "/usr/local/lib/fastploy-drill/as-root", "losetup", "--detach", "/dev/loop3"],
        ]);
        expect(commandLine("losetup", ["--detach", "/dev/loop3"], { root: true, uid: 0 })).toEqual([
            "losetup",
            ["--detach", "/dev/loop3"],
        ]);
        expect(commandLine("incus", ["list"], { uid: 1001 })).toEqual(["incus", ["list"]]);
    });
});
