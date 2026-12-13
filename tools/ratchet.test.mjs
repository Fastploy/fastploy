import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { compareWithBase, countMetrics, run } from "./ratchet.mjs";

const source = (file, text) => ({ file, text });

describe("ratchet counts", () => {
    it("counts fixed waits, elapsed-time limits and Go sleeps in tests, but not in the product or a polled condition", () => {
        const counts = countMetrics([
            source(
                "src/server/apps/app.unit.spec.ts",
                [
                    "await new Promise((resolve) => setTimeout(resolve, 500));",
                    "await sleep(1_000);",
                    "expect(Date.now() - started).toBeLessThan(2_000);",
                    "expect(await stopSeconds(pod)).toBeLessThan(25);",
                    "expect(mocks.save.mock.invocationCallOrder[0]).toBeLessThan(mocks.deploy.mock.invocationCallOrder[0]);",
                    "await expect.poll(() => pod.status).toBe('Running');",
                ].join("\n"),
            ),
            source("e2e/sign-in.spec.ts", "await page.waitForTimeout(2_000);\n"),
            source("src/__tests__/prisma-test.utils.ts", "if (elapsed < 30_000) await delay(1_000);\n"),
            source("src/server/retry.ts", "await new Promise((resolve) => setTimeout(resolve, 500));\n"),
            source("agent/internal/volumes/image/store_test.go", "time.Sleep(100 * time.Millisecond)\n"),
            source("agent/internal/volumes/image/store.go", "time.Sleep(time.Second)\n"),
        ]);
        expect(counts).toEqual({
            testFixedWaits: 4,
            testElapsedLimits: 3,
            goTestSleeps: 1,
            handMadeRelativeTimes: 0,
            intlOutsideFormat: 0,
        });
    });

    it("counts dashboard files that pair a relative time with a hand-made title, not RelativeTime or a sentence", () => {
        const counts = countMetrics([
            source(
                "src/web/pages/runs.tsx",
                "<span title={formatDateTime(run.at)}>\n    {formatRelativeTime(run.at)}\n</span>\n",
            ),
            source("src/web/pages/keys.tsx", "<RelativeTime at={key.usedAt} />\n"),
            source("src/web/pages/overview.tsx", 'const line = "Last deployed " + formatRelativeTime(latest.at);\n'),
            source(
                "src/web/pages/runs.unit.spec.tsx",
                "<span title={formatDateTime(at)}>{formatRelativeTime(at)}</span>\n",
            ),
        ]);
        expect(counts.handMadeRelativeTimes).toBe(1);
    });

    it("counts files that format dates or numbers outside src/shared/format", () => {
        const counts = countMetrics([
            source("src/web/pages/list.tsx", "const label = count.toLocaleString();\n"),
            source("src/server/report.ts", 'const day = date.toLocaleDateString("en-US");\n'),
            source("src/shared/zone.ts", 'new Intl.DateTimeFormat("en-US", { timeZone });\n'),
            source("src/shared/format/date.ts", 'const format = new Intl.DateTimeFormat("en-US");\n'),
            source("src/shared/format/number.ts", 'const grouped = new Intl.NumberFormat("en-US");\n'),
            source("src/web/pages/list.unit.spec.tsx", "count.toLocaleString();\n"),
        ]);
        expect(counts.intlOutsideFormat).toBe(3);
    });
});

describe("ratchet comparison", () => {
    const base = { testFixedWaits: 10, testElapsedLimits: 5, intlOutsideFormat: 20 };

    it("passes counts equal to the base's, and counts that fell", () => {
        expect(compareWithBase(base, base)).toEqual([]);
        expect(compareWithBase({ ...base, intlOutsideFormat: 19 }, base)).toEqual([]);
    });

    it("fails a count above the one its metric allows, even when the base held more", () => {
        expect(compareWithBase({ ...base, handMadeRelativeTimes: 1 }, { ...base, handMadeRelativeTimes: 3 })).toEqual([
            "dashboard files that put formatRelativeTime beside a formatDateTime title (use RelativeTime) is 1, above 0 allowed.",
        ]);
    });

    it("fails a count that rose above the base's", () => {
        expect(compareWithBase({ ...base, testFixedWaits: 11, intlOutsideFormat: 19 }, base)).toEqual([
            "fixed waits in tests (setTimeout, sleep or waitForTimeout as the wait; wait for a condition) rose to 11, above 10 at the base.",
        ]);
    });
});

const directories = [];
afterEach(async () => {
    await Promise.all(directories.splice(0).map((directory) => fs.rm(directory, { recursive: true, force: true })));
});

/** A Git repository with one commit of `files`, on a branch the tests compare with. */
async function repository(files) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "fastploy-ratchet-test-"));
    directories.push(root);
    const git = (...args) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
    for (const [file, text] of Object.entries(files)) {
        await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
        await fs.writeFile(path.join(root, file), text);
    }
    git("init", "--quiet", "--initial-branch", "base");
    git("add", ".");
    git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--quiet", "-m", "base");
    git("checkout", "--quiet", "-b", "change");
    return { root, git };
}

describe("ratchet command", () => {
    it("holds the base's counts and fails when a formatting file is added", async () => {
        const { root, git } = await repository({
            "src/web/format.ts": "export const label = count.toLocaleString();\n",
        });
        const log = vi.spyOn(console, "log").mockImplementation(() => {});
        const error = vi.spyOn(console, "error").mockImplementation(() => {});
        onTestFinished(() => vi.restoreAllMocks());

        expect(run(root, ["--base", "base"])).toBe(0);
        expect(log).toHaveBeenLastCalledWith(expect.stringContaining('"intlOutsideFormat":1'));
        await fs.writeFile(path.join(root, "src/web/more.ts"), "count.toLocaleString();\n");
        git("add", ".");
        expect(run(root, ["--base", "base"])).toBe(1);
        expect(error).toHaveBeenCalledWith(expect.stringContaining("rose to 2, above 1 at the base."));
    });

    it("fails a fixed wait added to a spec or a Go test", async () => {
        const { root, git } = await repository({ "agent/main.go": "package main\n" });
        vi.spyOn(console, "log").mockImplementation(() => {});
        const error = vi.spyOn(console, "error").mockImplementation(() => {});
        onTestFinished(() => vi.restoreAllMocks());

        await fs.writeFile(path.join(root, "agent/wait_test.go"), "time.Sleep(time.Second)\n");
        git("add", ".");
        expect(run(root, ["--base", "base"])).toBe(1);
        expect(error).toHaveBeenCalledWith("time.Sleep calls in Go tests rose to 1, above 0 at the base.");
    });

    it("compares with where the branch left the base, not the base's later commits", async () => {
        const { root, git } = await repository({
            "src/web/format.ts": "export const label = count.toLocaleString();\n",
        });
        vi.spyOn(console, "log").mockImplementation(() => {});
        vi.spyOn(console, "error").mockImplementation(() => {});
        onTestFinished(() => vi.restoreAllMocks());
        const commit = (message) =>
            git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--quiet", "-am", message);

        // The base removes its formatting after the branch left it; the branch, which kept it, still holds.
        git("checkout", "--quiet", "base");
        await fs.writeFile(path.join(root, "src/web/format.ts"), "export {};\n");
        commit("remove the formatting");
        git("checkout", "--quiet", "change");
        expect(run(root, ["--base", "base"])).toBe(0);
    });
});
