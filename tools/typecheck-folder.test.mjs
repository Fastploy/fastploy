import { describe, expect, it } from "vitest";
import { failedWithoutDiagnostics, ownDiagnostics, verdict } from "./typecheck-folder.mjs";

const output = [
    "src/server/stacks/compose-adapter.service.ts(12,5): error TS18048: 'port' is possibly 'undefined'.",
    "src/worker/main.ts(128,21): error TS2322: Type 'string | undefined' is not assignable to type 'string'.",
    "  Type 'undefined' is not assignable to type 'string'.",
    "src/shared/utils/cron-schedule.utils.ts(3,9): error TS2532: Object is possibly 'undefined'.",
    "  The continuation of a finding outside the flagged folders.",
    "src/api/bind.ts(4,1): error TS2304: Cannot find name 'missing'.",
    "src/shared/contracts/v1/app.ts(2,1): error TS2304: Cannot find name 'other'.",
    "",
].join("\n");

describe("typecheck-folder", () => {
    it("keeps the folder's findings with their continuation lines, and leaves out the files it imports", () => {
        expect(ownDiagnostics(output, ["src/worker/"])).toEqual([
            "src/worker/main.ts(128,21): error TS2322: Type 'string | undefined' is not assignable to type 'string'.",
            "  Type 'undefined' is not assignable to type 'string'.",
        ]);
    });

    it("keeps the findings of every folder it is given", () => {
        expect(ownDiagnostics(output, ["src/api/", "src/shared/contracts/"])).toEqual([
            "src/api/bind.ts(4,1): error TS2304: Cannot find name 'missing'.",
            "src/shared/contracts/v1/app.ts(2,1): error TS2304: Cannot find name 'other'.",
        ]);
    });

    it("keeps a diagnostic about the configuration itself", () => {
        expect(ownDiagnostics("error TS5023: Unknown compiler option 'noUnchecked'.\n", ["src/worker/"])).toEqual([
            "error TS5023: Unknown compiler option 'noUnchecked'.",
        ]);
    });

    it("finds nothing when only imported files fail", () => {
        expect(
            ownDiagnostics("src/server/a.ts(1,1): error TS2532: Object is possibly 'undefined'.\n  More about it.\n", [
                "src/worker/",
            ]),
        ).toEqual([]);
    });

    it("fails a run that exited with an error but named no diagnostic", () => {
        expect(failedWithoutDiagnostics(1, "panic: runtime error\n")).toBe(true);
        expect(failedWithoutDiagnostics(2, output)).toBe(false);
        expect(failedWithoutDiagnostics(0, "")).toBe(false);
    });

    it("fails with the folder's own findings, whether tsc printed them on stdout or stderr", () => {
        expect(verdict({ status: 2, stdout: output, stderr: "" }, ["src/api/"])).toEqual({
            print: "src/api/bind.ts(4,1): error TS2304: Cannot find name 'missing'.",
            exitCode: 1,
        });
        expect(
            verdict({ status: 1, stdout: "", stderr: "error TS5058: The specified path does not exist.\n" }, [
                "src/worker/",
            ]),
        ).toEqual({
            print: "error TS5058: The specified path does not exist.",
            exitCode: 1,
        });
    });

    it("passes when only imported files fail, or nothing does", () => {
        expect(verdict({ status: 2, stdout: output, stderr: "" }, ["src/cli/"])).toEqual({ exitCode: 0 });
        expect(verdict({ status: 0, stdout: "", stderr: "" }, ["src/worker/"])).toEqual({ exitCode: 0 });
    });

    it("prints everything tsc said and keeps its exit code when it failed without a diagnostic", () => {
        expect(verdict({ status: 3, stdout: "", stderr: "panic: runtime error\n" }, ["src/worker/"])).toEqual({
            print: "panic: runtime error\n",
            exitCode: 3,
        });
        expect(verdict({ status: null, stdout: "Killed\n", stderr: "" }, ["src/worker/"])).toEqual({
            print: "Killed\n",
            exitCode: 1,
        });
    });

    it("throws when tsc could not be started", () => {
        const error = Object.assign(new Error("spawnSync tsc ENOENT"), { code: "ENOENT" });
        expect(() => verdict({ error, status: null, stdout: null, stderr: null }, ["src/worker/"])).toThrow(error);
    });
});
