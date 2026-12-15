import { describe, expect, it, vi } from "vitest";
import { GO_PATHS, parseCommand } from "./ci-changes.mjs";

describe("parseCommand", () => {
    it("reads the files changed since --base, with nothing forced", () => {
        const changedSince = vi.fn(() => ["src/web/main.tsx"]);
        expect(parseCommand(["--base", "origin/main"], changedSince)).toEqual({
            changed: ["src/web/main.tsx"],
            all: false,
            force: [],
        });
        expect(changedSince).toHaveBeenCalledWith("origin/main");
    });

    it("selects everything with --all, without asking git, and keeps the jobs a label forces", () => {
        const changedSince = vi.fn();
        expect(parseCommand(["--all", "--force", "e2e", "--force", "visual"], changedSince)).toEqual({
            changed: [],
            all: true,
            force: ["e2e", "visual"],
        });
        expect(changedSince).not.toHaveBeenCalled();
    });

    it("refuses a job that cannot be forced, naming those that can", () => {
        expect(() => parseCommand(["--all", "--force", "e2e", "--force", "images"], vi.fn())).toThrow(
            "Only e2e, visual can be forced, not images.",
        );
    });

    it("needs a base or --all", () => {
        expect(() => parseCommand(["--force", "e2e"], vi.fn())).toThrow(
            "Name the base with --base REF, or select everything with --all.",
        );
    });
});

describe("GO_PATHS", () => {
    it("selects the Go tests for the Agent and for the drill tools go-integration runs them with", () => {
        for (const file of [
            "agent/go.mod",
            "tools/drills/agent-tests.sh",
            "tools/drills/guest.mjs",
            "tools/drills/test-bed.sh",
        ]) {
            expect(GO_PATHS.test(file), file).toBe(true);
        }
        for (const file of ["tools/drills/dr-distros.sh", "tools/drills/guest.test.mjs", "src/web/main.tsx"]) {
            expect(GO_PATHS.test(file), file).toBe(false);
        }
    });
});
