import { fakeApi, LINK, run, stackService, stackSummary, tempRepository, testContext } from "../cli-test.fixture";
import { changesDiscard, changesList } from "./changes";

const stack = stackSummary({ services: [stackService({ name: "web", appId: "app-web", appType: "APP", urls: [] })] });
const cpu = {
    key: "setting:cpuLimit",
    label: "CPU cap",
    kind: "changed",
    before: "0.5 cores",
    after: "1 cores",
    discardable: true,
    destructive: false,
};
const variable = {
    key: "variable:API_KEY",
    label: "Variable API_KEY",
    kind: "added",
    discardable: true,
    destructive: false,
};
const volume = {
    key: "volume:v1",
    label: "Volume /data",
    kind: "added",
    after: "/data · 10 GB",
    discardable: true,
    destructive: true,
};

function setup(routes: Record<string, unknown>) {
    const repository = tempRepository(LINK);
    const server = fakeApi({ "GET /api/v1/environments/environment/stack": stack, ...routes });
    return { server, context: testContext({ cwd: repository.root, fetch: server.fetch }) };
}

describe("changes", () => {
    it("lists a service's pending changes old → new, variables by name only", async () => {
        const { context } = setup({ "GET /api/v1/apps/app-web/changes": { changes: [cpu, variable] } });
        const result = await run(changesList, context, "web");
        expect(result.data).toEqual({ service: "web", changes: [cpu, variable] });
        expect(result.text).toBe(
            "web deploys these changes:\n  CPU cap: 0.5 cores → 1 cores (setting:cpuLimit)\n  Variable API_KEY: added (variable:API_KEY)",
        );
    });

    it("says so when nothing waits to deploy", async () => {
        const { context } = setup({ "GET /api/v1/apps/app-web/changes": { changes: [] } });
        expect((await run(changesList, context)).text).toBe("web has no changes waiting to deploy.");
    });
});

describe("changes discard", () => {
    it("discards the named changes and reports what is left", async () => {
        const { context, server } = setup({
            "GET /api/v1/apps/app-web/changes": { changes: [cpu, { ...volume, after: undefined }] },
            "POST /api/v1/apps/app-web/changes/discard": { changes: [] },
        });
        const result = await run(changesDiscard, context, "web", "--key", "setting:cpuLimit");
        expect(server.calls.at(-1)).toMatchObject({ body: { keys: ["setting:cpuLimit"] } });
        expect(result.data).toEqual({ service: "web", discarded: ["setting:cpuLimit"], changes: [] });
        expect(result.text).toBe("Discarded 1 of web's changes. web has no changes waiting to deploy.");
    });

    it("asks before deleting what was added since, and --yes confirms", async () => {
        const { context, server } = setup({
            "GET /api/v1/apps/app-web/changes": { changes: [cpu, volume] },
            "POST /api/v1/apps/app-web/changes/discard": { changes: [] },
        });
        await expect(run(changesDiscard, context, "--all")).rejects.toMatchObject({
            exitCode: 2,
            code: "confirmation_required",
        });
        expect(server.calls.some(({ method }) => method === "POST")).toBe(false);
        const result = await run(changesDiscard, context, "--all", "--yes");
        expect(server.calls.at(-1)).toMatchObject({ method: "POST", body: {} });
        expect(result.data).toMatchObject({ discarded: ["setting:cpuLimit", "volume:v1"] });
    });

    it("needs --key or --all", async () => {
        await expect(run(changesDiscard, testContext())).rejects.toThrow("Name the changes with --key");
    });
});
