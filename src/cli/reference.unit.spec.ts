import path from "node:path";
import { COMMANDS, main } from "./main";
import { commandReference, fileReference, usageWithOptions } from "./reference";

// After changing the model or a command, update with
// `yarn vitest run --project unit src/cli/reference.unit.spec.ts -u`.
const repository = path.join(import.meta.dirname, "..", "..");

describe("generated references", () => {
    it("keeps the skill's and the docs' fastploy.yaml keys in step with the model", async () => {
        await expect(fileReference()).toMatchFileSnapshot(
            path.join(import.meta.dirname, "skills", "fastploy", "references", "file.md"),
        );
        await expect(fileReference()).toMatchFileSnapshot(
            path.join(repository, "public", "docs", "fastploy-yaml-reference.md"),
        );
        expect(fileReference()).not.toMatch(/\| `\w+` \| {2}\|/);
    });

    it("keeps the docs' CLI commands in step with the CLI", async () => {
        const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
        expect(await main(["help", "--markdown"])).toBe(0);
        const printed = String(out.mock.calls[0][0]);
        out.mockRestore();
        await expect(printed.trimEnd()).toMatchFileSnapshot(
            path.join(repository, "public", "docs", "cli-reference.md"),
        );
        for (const command of COMMANDS) expect(printed).toContain(`## fastploy ${command.name}\n`);
        expect(commandReference([], ["Global."])).toBe(
            "# CLI commands\n\nGenerated from the CLI itself; `fastploy <command> --help` prints the same for one command, and `fastploy help --json` prints every command as JSON, with whether it changes anything.\n\nGlobal.\n",
        );
    });

    it("puts the options before --, after which the CLI reads none", () => {
        expect(usageWithOptions({ name: "status" })).toBe("fastploy status [options]");
        expect(usageWithOptions({ name: "run", usage: "[service] -- <command...>" })).toBe(
            "fastploy run [service] [options] -- <command...>",
        );
        expect(usageWithOptions({ name: "db connect", usage: "<service> [-- <command...>]" })).toBe(
            "fastploy db connect <service> [options] [-- <command...>]",
        );
    });
});
