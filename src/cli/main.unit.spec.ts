import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { MAIN_CLI_COMMANDS } from "@/web/pages/settings/cli/cli-commands";
import { fakeApi, LINK, memoryKeychain, stackSummary, tempRepository } from "./cli-test.fixture";
import { COMMANDS, createContext, helpText, main } from "./main";

function capture() {
    const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const err = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    return {
        out: () => out.mock.calls.map(([text]) => String(text)).join(""),
        err: () => err.mock.calls.map(([text]) => String(text)).join(""),
    };
}

describe("fastploy", () => {
    afterEach(() => vi.restoreAllMocks());

    it("prints help, a command's help and the version", async () => {
        const io = capture();
        expect(await main([])).toBe(0);
        expect(io.out()).toContain("Usage: fastploy <command> [options]");
        expect(await main(["deploy", "--help"])).toBe(0);
        expect(io.out()).toContain("Usage: fastploy deploy [service] [options]");
        expect(io.out()).toContain("  --confirm-delete <service>");
        expect(await main(["run", "--help"])).toBe(0);
        expect(io.out()).toContain("Usage: fastploy run [service] [options] -- <command...>\n");
        expect(await main(["--version", "--json"])).toBe(0);
        expect(io.out()).toContain('{\n  "version": "0.0.0-dev"\n}');
        expect(await main(["--help", "--json"])).toBe(0);
        expect(io.out()).toContain('"name": "env request"');
        for (const command of COMMANDS) expect(helpText()).toContain(`  ${command.name} `);
    });

    it("has every command and option the dashboard's CLI page shows", () => {
        for (const { command, example } of MAIN_CLI_COMMANDS) {
            const found = COMMANDS.find(({ name }) => name === command);
            expect(found, command).toBeDefined();
            const options = example.match(/--[a-z-]+/g) ?? [];
            for (const option of options) expect(Object.keys(found?.options ?? {}), example).toContain(option.slice(2));
        }
    });

    it("describes every command for agents with help --json: options, and whether it changes anything", async () => {
        const io = capture();
        expect(await main(["help", "--json"])).toBe(0);
        const help = JSON.parse(io.out());
        expect(help).toMatchObject({
            version: "0.0.0-dev",
            globalOptions: expect.arrayContaining([
                { name: "--yes", type: "boolean", short: "-y", help: expect.stringContaining("Accept confirmations") },
            ]),
            exitCodes: {
                2: expect.stringContaining("A person must confirm"),
                7: expect.stringContaining("Waiting ran out"),
            },
        });
        expect(help.commands.map(({ name }: { name: string }) => name)).toEqual(COMMANDS.map(({ name }) => name));
        const byName = (name: string) => help.commands.find((command: { name: string }) => command.name === name);
        expect(byName("deploy")).toMatchObject({
            usage: "fastploy deploy [service]",
            changes: true,
            options: expect.arrayContaining([
                {
                    name: "--confirm-delete",
                    type: "string",
                    multiple: true,
                    help: "Delete this service, which is no longer in the file, with its data; repeat for each",
                },
            ]),
        });
        expect(byName("logs")).toMatchObject({
            usage: "fastploy logs [service]",
            changes: false,
            options: expect.arrayContaining([
                { name: "--follow", type: "boolean", short: "-f", help: expect.any(String) },
            ]),
        });
        const readOnly = help.commands.filter(({ changes }: { changes: boolean }) => !changes);
        expect(readOnly.map(({ name }: { name: string }) => name)).toEqual([
            "whoami",
            "doctor",
            "validate",
            "plan",
            "status",
            "changes",
            "cron",
            "cron runs",
            "logs",
            "metrics",
            "open",
            "env list",
            "backups list",
            "backups storage",
            "skill show",
            "schema",
        ]);
    });

    it("prints one command's help as JSON with --help --json", async () => {
        const io = capture();
        expect(await main(["rollback", "--help", "--json"])).toBe(0);
        expect(JSON.parse(io.out())).toMatchObject({
            name: "rollback",
            usage: "fastploy rollback [service]",
            changes: true,
            options: expect.arrayContaining([{ name: "--dry-run", type: "boolean", help: expect.any(String) }]),
        });
    });

    it("reports unknown commands and options, as JSON with --json", async () => {
        const io = capture();
        expect(await main(["dance"])).toBe(1);
        expect(io.err()).toBe("Error: Unknown command dance. Run fastploy --help.\n");
        expect(await main(["validate", "--frobnicate", "--json"])).toBe(1);
        expect(JSON.parse(io.out())).toMatchObject({ error: { code: "usage" } });
    });

    it("runs a command and prints its result, and exits with the command's code", async () => {
        const home = await mkdtemp(path.join(tmpdir(), "fastploy-main-"));
        const server = fakeApi({
            "GET /api/v1/whoami": {
                email: "ada@example.com",
                organization: { id: "org", name: "Acme" },
                organizationRole: "owner",
                key: { role: "FULL", projectIds: [], environmentIds: [] },
            },
        });
        const overrides = {
            home,
            env: { FASTPLOY_URL: "https://fastploy.test" },
            fetch: server.fetch,
            keychain: memoryKeychain({ "https://fastploy.test": "key" }),
        };
        const io = capture();
        expect(await main(["whoami", "--json"], overrides)).toBe(0);
        expect(JSON.parse(io.out())).toMatchObject({ email: "ada@example.com", source: "login" });
        expect(await main(["whoami", "--url", "https://elsewhere.test"], overrides)).toBe(3);
        expect(io.err()).toContain("Not logged in to https://elsewhere.test.");
        const failing = { ...overrides, fetch: vi.fn().mockRejectedValue("boom") };
        expect(await main(["schema", "--markdown"], failing)).toBe(0);
    });

    it("prints only what fastploy run's command printed, and leaves the words after -- to that command", async () => {
        const repository = tempRepository(LINK);
        const run = "/api/v1/apps/app-web/runs/6f1c2b9e-4d3a-4f5b-8c7d-1e2f3a4b5c6d";
        const server = fakeApi({
            "GET /api/v1/environments/environment/stack": stackSummary(),
            "POST /api/v1/apps/app-web/runs": { id: "6f1c2b9e-4d3a-4f5b-8c7d-1e2f3a4b5c6d" },
            [`GET ${run}`]: {
                id: "6f1c2b9e-4d3a-4f5b-8c7d-1e2f3a4b5c6d",
                job: null,
                trigger: "PERSON",
                command: "node report.js --json",
                status: "FAILED",
                exitCode: 3,
                startedAt: "2026-09-26T08:00:00.000Z",
                failure: "the command exited.",
            },
            [`GET ${run}/logs`]: { logs: "2026-09-26T08:00:01Z {}\n" },
        });
        const overrides = {
            cwd: repository.root,
            env: { FASTPLOY_URL: "https://fastploy.test" },
            fetch: server.fetch,
            keychain: memoryKeychain({ "https://fastploy.test": "key" }),
        };
        const io = capture();
        expect(await main(["run", "--", "node", "report.js", "--json"], overrides)).toBe(3);
        expect(io.out()).toBe("{}\n");
        expect(server.calls[1].body).toEqual({ command: "node report.js --json", timeoutMinutes: 60, followed: true });

        expect(await main(["run", "--", "--json"], { ...overrides, cwd: tmpdir() })).toBe(1);
        expect(io.out()).toBe("{}\n");
        expect(io.err()).toMatch(/^Error: /m);
    });

    it("never asks questions when an agent or CI runs it, even in a terminal", async () => {
        const home = await mkdtemp(path.join(tmpdir(), "fastploy-main-"));
        const terminal = [process.stdin, process.stderr].map((stream) =>
            Object.getOwnPropertyDescriptor(stream, "isTTY"),
        );
        Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
        Object.defineProperty(process.stderr, "isTTY", { value: true, configurable: true });
        try {
            const interactive = async (env: Record<string, string>) =>
                (await createContext({}, { home, env })).interactive;
            expect(await interactive({})).toBe(true);
            expect(await interactive({ CLAUDECODE: "1" })).toBe(false);
            expect(await interactive({ CI: "true" })).toBe(false);
            expect(await interactive({ CODEX_THREAD_ID: "thread-1" })).toBe(false);
            expect(await interactive({ CI: "false", GEMINI_CLI: "0" })).toBe(true);
        } finally {
            [process.stdin, process.stderr].forEach((stream, index) => {
                const descriptor = terminal[index];
                if (descriptor) Object.defineProperty(stream, "isTTY", descriptor);
                else delete (stream as { isTTY?: boolean }).isTTY;
            });
        }
    });

    it("builds a context from flags, the environment and the last login", async () => {
        const home = await mkdtemp(path.join(tmpdir(), "fastploy-main-"));
        const context = await createContext({ json: true, yes: true }, { home, env: {} });
        expect(context).toMatchObject({
            json: true,
            yes: true,
            interactive: false,
            origin: "https://app.fastploy.com",
        });
        expect(context.configDir).toBe(path.join(home, ".config", "fastploy"));
        expect((await createContext({ url: "http://localhost:3000" }, { home, env: {} })).origin).toBe(
            "http://localhost:3000",
        );
        expect(await context.openUrl("javascript:alert(1)")).toBe(false);
        expect(context.now()).toBeGreaterThan(0);
    });
});
