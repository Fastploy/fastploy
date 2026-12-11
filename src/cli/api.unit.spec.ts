import { v1Contracts } from "@/shared/contracts/v1";
import { api, postPublic } from "./api";
import { fakeApi, testContext } from "./cli-test.fixture";
import { CliError } from "./errors";

const problem = (status: number, body: object) => () => Response.json(body, { status });
const whoami = {
    email: "owner@example.com",
    organization: { id: "org-1", name: "Acme" },
    organizationRole: "owner",
    key: { role: "FULL", projectIds: [], environmentIds: [] },
};
const appRestore = { appId: "app-web", restoreId: "restore-1" };
const restore = {
    id: "restore-1",
    backupId: "backup-1",
    status: "COMPLETED",
    safetyBackupId: null,
    recoveredAt: null,
    completeUntil: null,
    recoveredLsn: null,
    recoveredTo: null,
    error: null,
    createdAt: "2026-11-24T08:00:00.000Z",
    finishedAt: "2026-11-24T08:05:00.000Z",
};

describe("CLI API client", () => {
    it("sends the key, the CLI version and JSON to the contract's path, and names the contract", async () => {
        const server = fakeApi({
            "POST /api/v1/apps/app-web/variables": ({ body }: { body: { variables: object } }) => ({
                names: Object.keys(body.variables),
            }),
        });
        const client = api(testContext({ fetch: server.fetch }));
        expect(
            await client.call(v1Contracts.setAppVariables, {
                params: { appId: "app-web" },
                body: { variables: { PORT: "3000" } },
            }),
        ).toEqual({ names: ["PORT"] });
        const [call] = server.calls;
        expect(call.contract).toBe("setAppVariables");
        expect(call.body).toEqual({ variables: { PORT: "3000" } });
        expect(call.headers.get("authorization")).toBe("Bearer fp_test_key");
        expect(call.headers.get("fastploy-cli-version")).toBe("0.0.0-dev");
        expect(call.headers.get("content-type")).toBe("application/json");
        expect(call.headers.get("user-agent")).toBe("fastploy-cli/0.0.0-dev");
    });

    it("answers with the contract's types: dates as Date", async () => {
        const server = fakeApi({ "GET /api/v1/apps/app-web/restores/restore-1": restore });
        const result = await api(testContext({ fetch: server.fetch })).call(v1Contracts.getRestore, {
            params: appRestore,
        });
        expect(result.finishedAt).toEqual(new Date("2026-11-24T08:05:00.000Z"));
        expect(server.calls[0].contract).toBe("getRestore");
    });

    it("names the coding agent or CI running it in the User-Agent", async () => {
        const agentOf = async (env: Record<string, string>) => {
            const server = fakeApi({ "GET /api/v1/whoami": whoami });
            await api(testContext({ fetch: server.fetch, env })).call(v1Contracts.whoami);
            return server.calls[0].headers.get("user-agent");
        };
        expect(await agentOf({ CLAUDECODE: "1" })).toBe("fastploy-cli/0.0.0-dev (claude-code)");
        expect(await agentOf({ AI_AGENT: "claude-code_2-1-284_agent", CLAUDECODE: "1" })).toBe(
            "fastploy-cli/0.0.0-dev (claude-code_2-1-284_agent)",
        );
        expect(await agentOf({ AI_AGENT: "evil (x)\r\nX-Injected: 1" })).toBe(
            "fastploy-cli/0.0.0-dev (evilxX-Injected1)",
        );
        expect(await agentOf({ CI: "true" })).toBe("fastploy-cli/0.0.0-dev (ci)");
        expect(await agentOf({ CI: "false", CODEX_THREAD_ID: "0" })).toBe("fastploy-cli/0.0.0-dev");

        const server = fakeApi({ "POST /api/cli/device/code": {} });
        await postPublic(testContext({ fetch: server.fetch, env: { CURSOR_AGENT: "1" } }), "/api/cli/device/code", {});
        expect(server.calls[0].headers.get("user-agent")).toBe("fastploy-cli/0.0.0-dev (cursor)");
    });

    it("turns problems into errors that name the fix", async () => {
        const answers: Record<string, () => Response> = {
            old: problem(426, { minimum: "0.6.0" }),
            expired: problem(401, {}),
            forbidden: problem(403, { detail: "Not your Project." }),
            broken: problem(500, { title: "Internal Server Error" }),
            refused: problem(400, { detail: "This API key can only read." }),
            plain: () => new Response("upstream timeout", { status: 502 }),
            empty: () => new Response(null, { status: 400 }),
            gateway: () => new Response(null, { status: 502, statusText: "Bad Gateway" }),
        };
        const server = fakeApi(
            Object.fromEntries(Object.entries(answers).map(([appId, answer]) => [`GET /api/v1/apps/${appId}`, answer])),
        );
        const client = api(testContext({ fetch: server.fetch }));
        const failure = (appId: string) =>
            client.call(v1Contracts.getApp, { params: { appId } }).then(
                () => new CliError("expected a failure"),
                (error: CliError) => error,
            );
        expect(await failure("old")).toMatchObject({ code: "cli_outdated", details: { minimum: "0.6.0" } });
        expect((await failure("old")).message).toContain("which needs 0.6.0. Run fastploy update, then retry.");
        expect(await failure("expired")).toMatchObject({
            code: "unauthorized",
            exitCode: 3,
            message: "Your login expired or was revoked. Run fastploy login.",
        });
        expect(await failure("forbidden")).toMatchObject({
            code: "forbidden",
            exitCode: 3,
            message: "Not your Project.",
        });
        expect(await failure("missing")).toMatchObject({
            code: "not_found",
            message: "No route GET /api/v1/apps/missing",
        });
        expect((await failure("broken")).message).toBe(
            "Fastploy failed (500): Internal Server Error Try again shortly.",
        );
        expect(await failure("refused")).toMatchObject({
            code: "rejected",
            message: "This API key can only read.",
        });
        expect((await failure("plain")).message).toContain("upstream timeout");
        expect(await failure("empty")).toMatchObject({ code: "rejected", message: "Fastploy answered 400." });
        expect((await failure("gateway")).message).toBe(
            "Fastploy failed (502): Fastploy answered 502. Try again shortly.",
        );

        const withToken = api(testContext({ fetch: server.fetch, env: { FASTPLOY_TOKEN: "ci" } }));
        const refused = await withToken.call(v1Contracts.getApp, { params: { appId: "expired" } }).catch((e) => e);
        expect((refused as CliError).message).toBe(
            "FASTPLOY_TOKEN was refused. Create a new key in Settings > Account and security > API keys.",
        );
    });

    it("answers undefined for a route whose contract answers nothing", async () => {
        const server = fakeApi({ "DELETE /api/v1/stacks/stack": () => new Response(null, { status: 200 }) });
        const client = api(testContext({ fetch: server.fetch }));
        await expect(client.call(v1Contracts.unlinkStack, { params: { stackId: "stack" } })).resolves.toBeUndefined();
    });

    it("reads again after a dropped connection or a gateway error, but never repeats a write unless asked", async () => {
        let reads = 0;
        const server = fakeApi({
            "GET /api/v1/apps/app-web/restores/restore-1": () =>
                ++reads < 3 ? new Response("bad gateway", { status: 502 }) : restore,
            "POST /api/v1/apps/app-web/restart": () => new Response("bad gateway", { status: 502 }),
        });
        const context = testContext({ fetch: server.fetch });
        const sleep = vi.spyOn(context, "sleep");
        expect(await api(context).call(v1Contracts.getRestore, { params: appRestore })).toMatchObject({
            status: "COMPLETED",
        });
        expect(sleep.mock.calls).toEqual([[1_000], [2_000]]);

        const restart = { params: { appId: "app-web" } };
        await expect(api(context).call(v1Contracts.restartApp, restart)).rejects.toMatchObject({
            code: "server_error",
        });
        expect(server.calls.filter(({ contract }) => contract === "restartApp")).toHaveLength(1);

        await expect(api(context).call(v1Contracts.restartApp, restart, { retry: true })).rejects.toMatchObject({
            code: "server_error",
        });
        expect(server.calls.filter(({ contract }) => contract === "restartApp")).toHaveLength(4);

        const flaky = vi
            .fn()
            .mockRejectedValueOnce(new TypeError("fetch failed"))
            .mockResolvedValue(Response.json(whoami));
        expect(await api(testContext({ fetch: flaky })).call(v1Contracts.whoami)).toEqual(whoami);
        expect(flaky).toHaveBeenCalledTimes(2);
    });

    it("waits out a rate limit for as long as Retry-After says, then sends again, a write too", async () => {
        let attempts = 0;
        const server = fakeApi({
            "POST /api/v1/apps/app-web/restart": () =>
                ++attempts < 3
                    ? Response.json({ detail: "Too many attempts." }, { status: 429, headers: { "retry-after": "7" } })
                    : Response.json({ deploymentId: "deployment-1" }),
        });
        const context = testContext({ fetch: server.fetch });
        const sleep = vi.spyOn(context, "sleep");
        // A refused request was never handled, so even a write is safe to send again.
        expect(await api(context).call(v1Contracts.restartApp, { params: { appId: "app-web" } })).toEqual({
            deploymentId: "deployment-1",
        });
        expect(sleep.mock.calls).toEqual([[7_000], [7_000]]);
    });

    it("backs off without Retry-After, and gives up with a rate_limited error after five tries", async () => {
        const server = fakeApi({
            "GET /api/v1/whoami": () => Response.json({ detail: "Too many attempts." }, { status: 429 }),
        });
        const context = testContext({ fetch: server.fetch });
        const sleep = vi.spyOn(context, "sleep");
        await expect(api(context).call(v1Contracts.whoami)).rejects.toMatchObject({
            code: "rate_limited",
            message: expect.stringContaining("Fastploy is limiting this key's requests"),
        });
        expect(server.calls).toHaveLength(5);
        expect(sleep.mock.calls).toEqual([[2_000], [4_000], [8_000], [16_000]]);
    });

    it("never waits longer than a minute at a time, whatever Retry-After asks", async () => {
        let attempts = 0;
        const server = fakeApi({
            "GET /api/v1/whoami": () =>
                ++attempts < 2
                    ? new Response(null, { status: 429, headers: { "retry-after": "3600" } })
                    : Response.json(whoami),
        });
        const context = testContext({ fetch: server.fetch });
        const sleep = vi.spyOn(context, "sleep");
        expect(await api(context).call(v1Contracts.whoami)).toEqual(whoami);
        expect(sleep.mock.calls).toEqual([[60_000]]);
    });

    it("names the address it cannot reach, and posts device login without a key", async () => {
        const offline = testContext({ fetch: vi.fn().mockRejectedValue(new TypeError("fetch failed")) });
        await expect(api(offline).call(v1Contracts.whoami)).rejects.toMatchObject({
            code: "network",
            message: "Cannot reach https://fastploy.test (fetch failed). Check the address and your connection.",
        });
        const server = fakeApi({ "POST /api/cli/device/code": { ok: true } });
        const response = await postPublic(testContext({ fetch: server.fetch }), "/api/cli/device/code", { a: 1 });
        expect(await response.json()).toEqual({ ok: true });
        expect(server.calls[0].headers.get("authorization")).toBeNull();
    });
});

describe("answers this CLI does not know", () => {
    const run = {
        name: "run-1",
        job: null,
        trigger: "PERSON",
        command: "ls",
        status: "PAUSED",
        exitCode: null,
        startedAt: "2026-11-24T08:00:00.000Z",
        reason: "a field a newer server added",
    };

    it("keeps a value a newer server added, such as a new run status, and still revives dates", async () => {
        const fetch = vi.fn(async () => Response.json(run));
        const result = await api(testContext({ fetch })).call(v1Contracts.getRun, {
            params: { appId: "app-web", runId: "6f1c2b9e-4d3a-4f5b-8c7d-1e2f3a4b5c6d" },
        });
        expect(result).toMatchObject({ status: "PAUSED", startedAt: new Date(run.startedAt) });
    });

    it("says this CLI may be older than the server when an answer cannot be read", async () => {
        const fetch = vi.fn(async () => new Response("<html>Sign in</html>"));
        await expect(api(testContext({ fetch })).call(v1Contracts.whoami)).rejects.toMatchObject({
            code: "unreadable_answer",
            message:
                "GET /whoami answered with a body that is not JSON. This CLI (0.0.0-dev) may be older than https://fastploy.test; run fastploy update, then retry.",
        });
    });
});

describe("the fake REST API", () => {
    it("refuses a fixture its contract's response does not accept", async () => {
        const server = fakeApi({ "GET /api/v1/whoami": { email: "owner@example.com" } });
        await expect(api(testContext({ fetch: server.fetch })).call(v1Contracts.whoami)).rejects.toThrow(
            "The fixture for whoami does not match its contract's response",
        );
    });

    it("refuses a call under /api/v1 that no contract describes", async () => {
        const server = fakeApi({});
        await expect(server.fetch("https://fastploy.test/api/v1/nothing-here")).rejects.toThrow(
            "GET /api/v1/nothing-here matches no contract in v1Contracts.",
        );
    });
});
