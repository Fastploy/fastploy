import { writeFile } from "node:fs/promises";
import path from "node:path";
import { createTestApp } from "@/__tests__/app-test.utils";
import {
    DASHBOARD_PROJECT,
    fakeApi,
    LINK,
    run,
    stackSummary,
    tempFolder,
    tempRepository,
    testContext,
    WITHOUT_REPOSITORY,
} from "../cli-test.fixture";
import { envBuild, envImport, envList, envRequest, envSet, envUnset } from "./env";

function setup(routes: Record<string, unknown> = {}, options: Parameters<typeof testContext>[0] = {}) {
    const repository = tempRepository(LINK);
    const server = fakeApi({
        "GET /api/v1/environments/environment/stack": stackSummary(),
        "GET /api/v1/apps?projectId=project": [],
        "POST /api/v1/apps/app-web/variables": { names: ["A"] },
        "POST /api/v1/environments/environment/variables": { names: ["A"] },
        ...routes,
    });
    return { ...repository, server, context: testContext({ cwd: repository.root, fetch: server.fetch, ...options }) };
}

const request = (patch: object = {}) => ({
    id: "request",
    url: "https://fastploy.test/variable-requests/request",
    names: ["A", "B"],
    set: [],
    expiresAt: "2026-09-27T08:00:00.000Z",
    completedAt: null,
    expired: false,
    ...patch,
});

describe("env", () => {
    it("lists names and the Zeeli Vault keys, never values", async () => {
        const { context } = setup({
            "GET /api/v1/apps/app-web/variables": {
                names: ["A", "B"],
                vaultSelection: "SELECTED",
                vaultKeys: ["C"],
                buildVariableNames: [],
            },
            "GET /api/v1/environments/environment/variables": { names: ["SHARED"] },
            "GET /api/v1/apps/app-web/variables?preview=true": {
                names: [],
                vaultSelection: "ALL",
                vaultKeys: [],
                buildVariableNames: [],
            },
        });
        expect((await run(envList, context, "--service", "web")).text).toBe(
            "web in Production:\n  A\n  B\nZeeli Vault: C",
        );
        expect((await run(envList, context)).text).toBe("Production (shared):\n  SHARED");
        expect((await run(envList, context, "--service", "web", "--preview")).text).toBe(
            "web (Preview) in Production:\nZeeli Vault: every key of the linked environment",
        );
        await expect(run(envList, context, "--preview")).rejects.toThrow("--preview needs --service");
        await expect(run(envList, context, "--service", "api")).rejects.toThrow(
            "Production has no service api yet; its services: web. A service that is only in fastploy.yaml exists once fastploy deploy ran, which creates it and stops to wait for its secrets.",
        );
        const empty = setup({ "GET /api/v1/environments/environment/variables": { names: [] } });
        expect(await run(envList, empty.context, "--json")).toMatchObject({
            text: "Production (shared):\n  (none)",
            data: { names: [], target: "Production (shared)" },
        });
    });

    it("says nothing about Zeeli Vault when the Environment is not linked to it", async () => {
        const { context } = setup({
            "GET /api/v1/apps/app-web/variables": {
                names: ["A"],
                vaultSelection: null,
                vaultKeys: [],
                buildVariableNames: [],
            },
        });
        expect((await run(envList, context, "--service", "web")).text).toBe("web in Production:\n  A");
    });

    it("sets a value from standard input or a hidden prompt, and refuses values as arguments", async () => {
        const { context, server } = setup({}, { readStdin: async () => "s3cret\n" });
        const result = await run(envSet, context, "STRIPE_KEY", "--service", "web");
        expect(result.text).toBe("Set STRIPE_KEY for web in Production. Run fastploy deploy to apply it.");
        expect(JSON.stringify(result.data)).not.toContain("s3cret");
        expect(server.calls.at(-1)?.body).toEqual({ variables: { STRIPE_KEY: "s3cret" } });

        const prompt = vi.fn(async () => "typed");
        await run(envSet, { ...context, interactive: true, prompt }, "SHARED");
        expect(prompt).toHaveBeenCalledWith("Value for SHARED (hidden): ", { hidden: true });
        expect(server.calls.at(-1)).toMatchObject({
            path: "/api/v1/environments/environment/variables",
            body: { variables: { SHARED: "typed" } },
        });

        await expect(run(envSet, context, "STRIPE_KEY=s3cret")).rejects.toMatchObject({
            code: "usage",
            message: expect.stringContaining("Never pass a value as an argument"),
        });
        await expect(run(envSet, context, "1BAD")).rejects.toThrow("1BAD: use letters, digits and underscores.");
        await expect(run(envSet, context, "A", "B")).rejects.toThrow("Set one variable at a time");
        await expect(run(envSet, context)).rejects.toThrow("Name at least one variable.");
        await expect(run(envSet, { ...context, readStdin: async () => "" }, "A")).rejects.toThrow("No value for A.");
    });

    it("sets a value for a service that the file does not name, and names every service when there is none", async () => {
        const worker = createTestApp({
            id: "app-worker",
            name: "worker",
            projectId: "project",
            environmentId: "environment",
        });
        const { context, server } = setup(
            {
                "GET /api/v1/apps?projectId=project": [worker],
                "POST /api/v1/apps/app-worker/variables": { names: ["A"] },
            },
            { readStdin: async () => "value" },
        );

        const result = await run(envSet, context, "A", "--service", "worker");

        expect(server.calls.at(-1)).toMatchObject({ path: "/api/v1/apps/app-worker/variables" });
        expect(result.text).toBe("Set A for worker in Production. Run fastploy deploy worker to apply it.");
        await expect(run(envSet, context, "A", "--service", "wroker")).rejects.toMatchObject({
            code: "not_found",
            message: expect.stringContaining("Production has no service wroker yet; its services: web, worker."),
        });
    });

    it.each(WITHOUT_REPOSITORY)("sets a value without a repository, by $how", async ({ link, flags }) => {
        const server = fakeApi({ ...DASHBOARD_PROJECT, "POST /api/v1/apps/app-web/variables": { names: ["A"] } });
        const context = testContext({
            cwd: tempFolder(link),
            fetch: server.fetch,
            readStdin: async () => "value",
        });

        await run(envSet, context, "A", "--service", "web", ...flags);

        expect(server.calls.at(-1)).toMatchObject({ path: "/api/v1/apps/app-web/variables" });
        await expect(run(envSet, context, "A", "--service", "api", ...flags)).rejects.toThrow(
            "Production has no service api; its services: web, db.",
        );
    });

    it("lists which variables the service's build reads, marked or automatic", async () => {
        const { context } = setup({
            "GET /api/v1/apps/app-web/variables": {
                names: ["DATABASE_URL", "NEXT_PUBLIC_API_URL", "SENTRY_TOKEN"],
                buildVariableNames: ["SENTRY_TOKEN", "STRIPE_KEY"],
                vaultSelection: null,
                vaultKeys: [],
            },
        });
        const result = await run(envList, context, "--service", "web", "--json");
        expect(result.text).toBe(
            [
                "web in Production:",
                "  DATABASE_URL",
                "  NEXT_PUBLIC_API_URL (used at build, automatic)",
                "  SENTRY_TOKEN (used at build)",
                "Also used at build, from Zeeli Vault or references: STRIPE_KEY",
            ].join("\n"),
        );
        expect(result.data).toMatchObject({
            variables: [
                { name: "DATABASE_URL", build: false, automatic: false },
                { name: "NEXT_PUBLIC_API_URL", build: true, automatic: true },
                { name: "SENTRY_TOKEN", build: true, automatic: false },
            ],
            buildVariableNames: ["SENTRY_TOKEN", "STRIPE_KEY"],
        });
    });

    it("marks a variable Used at build with --build and unmarks it with --no-build", async () => {
        const { context, server } = setup(
            { "POST /api/v1/apps/app-web/variables/build": { buildVariableNames: ["SENTRY_TOKEN"] } },
            { readStdin: async () => "s3cret" },
        );
        const marked = await run(envSet, context, "SENTRY_TOKEN", "--service", "web", "--build");
        expect(marked.text).toBe(
            "Set SENTRY_TOKEN for web in Production, used at build. Run fastploy deploy to apply it.",
        );
        expect(marked.data).toMatchObject({ set: ["SENTRY_TOKEN"], build: true });
        expect(server.calls.slice(-2).map(({ path, body }) => [path, body])).toEqual([
            ["/api/v1/apps/app-web/variables", { variables: { SENTRY_TOKEN: "s3cret" } }],
            ["/api/v1/apps/app-web/variables/build", { build: { SENTRY_TOKEN: true } }],
        ]);

        const unmarked = await run(envSet, context, "SENTRY_TOKEN", "--service", "web", "--no-build");
        expect(unmarked.text).toContain(", not used at build.");
        expect(server.calls.at(-1)?.body).toEqual({ build: { SENTRY_TOKEN: false } });

        const calls = server.calls.length;
        await expect(run(envSet, context, "SHARED", "--build")).rejects.toThrow("Only a service builds");
        await expect(run(envSet, context, "A", "--service", "web", "--build", "--no-build")).rejects.toThrow(
            "Use --build or --no-build, not both.",
        );
        expect(server.calls.length).toBe(calls + 1);
    });

    it("marks names without setting a value, such as Zeeli Vault keys, and unmarks them with --off", async () => {
        const { context, server } = setup({
            "POST /api/v1/apps/app-web/variables/build": { buildVariableNames: ["STRIPE_KEY"] },
        });
        expect((await run(envBuild, context, "STRIPE_KEY", "--service", "web")).text).toBe(
            "STRIPE_KEY is used at build for web in Production. Run fastploy deploy to apply it.",
        );
        expect(server.calls.at(-1)?.body).toEqual({ build: { STRIPE_KEY: true } });
        const off = await run(envBuild, context, "A", "B", "--service", "web", "--off");
        expect(off.text).toBe(
            "A, B are no longer used at build for web in Production. Run fastploy deploy to apply it.",
        );
        expect(off.data).toMatchObject({ build: ["A", "B"], off: true, buildVariableNames: ["STRIPE_KEY"] });
        await expect(run(envBuild, context, "VITE_API", "--service", "web", "--off")).rejects.toThrow(
            "VITE_API: the build always reads names like these",
        );
        await expect(run(envBuild, context, "A")).rejects.toThrow("Only a service builds");
    });

    it("removes variables and imports a dotenv file, listing names only", async () => {
        const { context, server, root } = setup();
        expect((await run(envUnset, context, "A", "B", "--service", "web")).text).toBe(
            "Removed A, B from web in Production. Run fastploy deploy to apply it.",
        );
        expect(server.calls.at(-1)?.body).toEqual({ variables: { A: null, B: null } });

        await writeFile(path.join(root, ".env.production"), 'A=1\n# comment\nB="two words"\n');
        const imported = await run(envImport, context, ".env.production", "--service", "web");
        expect(imported.text).toBe("Set A, B for web in Production. Run fastploy deploy to apply it.");
        expect(server.calls.at(-1)?.body).toEqual({ variables: { A: "1", B: "two words" } });
        await writeFile(path.join(root, "empty.env"), "# nothing\n");
        await expect(run(envImport, context, "empty.env")).rejects.toThrow("empty.env has no variables.");
        await writeFile(path.join(root, "big.env"), Array.from({ length: 101 }, (_, i) => `V${i}=1`).join("\n"));
        await expect(run(envImport, context, "big.env")).rejects.toThrow("import at most 100 at once");
        await expect(run(envImport, context, "missing.env")).rejects.toThrow("missing.env does not exist.");
        await expect(run(envImport, context)).rejects.toThrow("Name the .env file to import.");
    });

    it("creates a request link, and waits until a person has set every value", async () => {
        let polls = 0;
        const { context, server } = setup({
            "POST /api/v1/variable-requests": request(),
            "GET /api/v1/variable-requests/request": () =>
                polls++ === 0
                    ? request({ set: ["A"] })
                    : request({ set: ["A", "B"], completedAt: "2026-09-26T08:05:00.000Z" }),
        });
        const created = await run(envRequest, context, "A", "B", "--service", "web", "--note", "From Stripe");
        expect(created.text).toBe(
            "Send this link to a person who has the values for web in Production:\nhttps://fastploy.test/variable-requests/request\nIt expires 2026-09-27T08:00:00.000Z. You will only see which names are set.",
        );
        expect(server.calls.at(-1)?.body).toEqual({
            appId: "app-web",
            preview: false,
            names: ["A", "B"],
            note: "From Stripe",
        });
        const waited = await run(envRequest, context, "A", "B", "--service", "web", "--wait");
        expect(waited.text).toBe("A, B are set. Run fastploy deploy to apply it.");

        const expired = setup({
            "POST /api/v1/variable-requests": request(),
            "GET /api/v1/variable-requests/request": request({ expired: true }),
        });
        await expect(run(envRequest, expired.context, "A", "--wait")).rejects.toThrow("The request expired");
        const slow = setup({
            "POST /api/v1/variable-requests": request(),
            "GET /api/v1/variable-requests/request": request({ set: ["A"] }),
        });
        await expect(run(envRequest, slow.context, "A", "--wait", "--timeout", "1")).rejects.toThrow(
            "Values are still missing after 1 minutes: B.",
        );
    });
});
