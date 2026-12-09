import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { devCommand } from "./dev-env.mjs";

describe("development commands", () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "fastploy-dev-env-"));
    const file = path.join(directory, ".env");
    afterEach(() => rmSync(file, { force: true }));

    it("run under Zeeli Vault when the checkout has no .env", () => {
        expect(devCommand(["yarn", "dev:watch"], { file, environment: { PATH: "/bin" } })).toEqual({
            program: "zeeli-vault",
            args: ["run", "--", "yarn", "dev:watch"],
            environment: { PATH: "/bin" },
        });
    });

    it("take .env's values, under those exported in the shell, when the checkout has one", () => {
        writeFileSync(file, "# copied from .env.example\nBETTER_AUTH_SECRET=from-file\nFP_SMTP_URL=\nPORT=3000\n");
        expect(devCommand(["node", "tools/dev-stack.mjs", "start"], { file, environment: { PORT: "4000" } })).toEqual({
            program: "node",
            args: ["tools/dev-stack.mjs", "start"],
            environment: { BETTER_AUTH_SECRET: "from-file", FP_SMTP_URL: "", PORT: "4000" },
        });
    });
});
