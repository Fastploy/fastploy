import {
    appDeployment,
    fakeApi,
    LINK,
    run,
    stackService,
    stackSummary,
    tempRepository,
    testContext,
} from "../cli-test.fixture";
import { CliError } from "../errors";
import { logs, open } from "./logs";

const linkedServices = stackSummary({
    services: [
        stackService({ name: "web", appId: "app-web", appType: "APP", urls: ["https://shop.example.com"] }),
        stackService({ name: "worker", appId: "app-worker", appType: "APP", urls: [] }),
        stackService({ name: "db", appId: "app-db", appType: "POSTGRES", urls: [] }),
    ],
});

const appLogs = (entries: object[], lines = 200) => ({ appId: "app-web", lines, logs: entries });
const deploymentLogs = (deploymentId: string, logs: string) => ({
    appId: "app-web",
    deploymentId,
    tailLines: 200,
    logs,
});

function setup(routes: Record<string, unknown> = {}, options: Parameters<typeof testContext>[0] = {}) {
    const repository = tempRepository(LINK);
    const server = fakeApi({ "GET /api/v1/environments/environment/stack": linkedServices, ...routes });
    return { server, context: testContext({ cwd: repository.root, fetch: server.fetch, ...options }) };
}

describe("logs", () => {
    it("prints recent lines, each prefixed by its Replica", async () => {
        const { context } = setup({
            "GET /api/v1/apps/app-web/logs?lines=50": appLogs(
                [
                    { replica: "web-1", logs: "one\ntwo\n" },
                    { replica: "web-2", logs: "three\n" },
                ],
                50,
            ),
        });
        const result = await run(logs, context, "web", "--lines", "50");
        expect(result.text).toBe("web-1 | one\nweb-1 | two\nweb-2 | three");
        expect(result.data).toEqual({ service: "web", lines: ["web-1 | one", "web-1 | two", "web-2 | three"] });
        await expect(run(logs, context)).rejects.toThrow(
            "Choose a service by its name as the first argument: web, worker, db.",
        );
        await expect(run(logs, context, "web", "--lines", "0")).rejects.toThrow("--lines takes a number");
    });

    it("prints only lines since a duration or a time with --since", async () => {
        const { context, server } = setup({
            "GET /api/v1/apps/app-web/logs": appLogs([{ replica: "web-1", logs: "late\n" }]),
        });
        expect((await run(logs, context, "web", "--since", "10m")).text).toBe("web-1 | late");
        expect(server.calls.at(-1)?.path).toBe(
            "/api/v1/apps/app-web/logs?lines=200&since=2026-09-26T07%3A50%3A00.000Z",
        );
        await run(logs, context, "web", "--since", "2026-09-25T00:00:00Z");
        expect(server.calls.at(-1)?.path).toMatch(/since=2026-09-25T00%3A00%3A00\.000Z$/);
        await expect(run(logs, context, "web", "--since", "yesterday")).rejects.toThrow(
            "--since takes a duration such as 10m, 2h or 1d, or a date and time; yesterday is neither.",
        );
    });

    it("says why there is nothing to print", async () => {
        const { context } = setup({
            "GET /api/v1/apps/app-web/logs?lines=200": appLogs([{ replica: "web-1", logs: "" }]),
            "GET /api/v1/apps/app-worker/logs?lines=200": appLogs([]),
        });
        expect(await run(logs, context, "web")).toEqual({
            data: { service: "web", lines: [] },
            text: "web has printed nothing yet.",
        });
        expect((await run(logs, context, "worker")).text).toBe(
            "worker has no running replicas. fastploy logs worker --deployment shows its latest deployment.",
        );
    });

    it("prints the latest deployment's log with --deployment", async () => {
        const { context } = setup({
            "GET /api/v1/apps/app-web/deploy": [
                appDeployment({ deploymentId: "d2", status: "ERROR" }),
                appDeployment({ deploymentId: "d1", status: "DEPLOYED" }),
            ],
            "GET /api/v1/apps/app-web/deploy/d2/logs?tailLines=200": deploymentLogs(
                "d2",
                "Cloning\nerror: no Dockerfile\n",
            ),
            "GET /api/v1/apps/app-worker/deploy": [],
        });
        const result = await run(logs, context, "web", "--deployment");
        expect(result.data).toEqual({
            service: "web",
            deploymentId: "d2",
            status: "ERROR",
            lines: ["Cloning", "error: no Dockerfile"],
        });
        expect(result.text).toBe("Cloning\nerror: no Dockerfile");
        await expect(run(logs, context, "worker", "--deployment")).rejects.toThrow("worker has not been deployed yet.");
    });

    it("prints an earlier deployment's log with --deployment-id", async () => {
        const { context } = setup({
            "GET /api/v1/apps/app-web/deploy": [
                appDeployment({ deploymentId: "d2", status: "ERROR" }),
                appDeployment({ deploymentId: "d1", status: "DEPLOYED" }),
            ],
            "GET /api/v1/apps/app-web/deploy/d1/logs?tailLines=200": deploymentLogs("d1", "Rollout finished\n"),
        });
        expect((await run(logs, context, "web", "--deployment-id", "d1")).data).toMatchObject({
            deploymentId: "d1",
            lines: ["Rollout finished"],
        });
        await expect(run(logs, context, "web", "--deployment-id", "d9")).rejects.toThrow("web has no Deployment d9.");
    });

    it("follows each replica from its last line's time, printing a line read again once", async () => {
        const replies = [
            [{ replica: "web-1", logs: "2026-09-26T07:59:58.5Z one\n2026-09-26T07:59:59.25Z two\n" }],
            [
                { replica: "web-1", logs: "2026-09-26T07:59:59.25Z two\n2026-09-26T08:00:01Z three\n" },
                { replica: "web-2", logs: "2026-09-26T08:00:01.5Z starting\n" },
            ],
            // A deploy replaced web-1.
            [{ replica: "web-2", logs: "2026-09-26T08:00:01.5Z starting\n2026-09-26T08:00:03Z ready\n" }],
        ];
        const { context, server } = setup({
            "GET /api/v1/apps/app-web/logs": () => {
                const reply = replies.shift();
                if (!reply) throw new CliError("stop");
                return appLogs(reply.map((entry) => entry));
            },
        });

        await expect(run(logs, context, "web", "-f", "--since", "1h")).rejects.toThrow();

        // Every line names its Replica, however many run at the time.
        expect(context.printed).toEqual([
            "web-1 | 2026-09-26T07:59:58.5Z one",
            "web-1 | 2026-09-26T07:59:59.25Z two",
            "web-1 | 2026-09-26T08:00:01Z three",
            "web-2 | 2026-09-26T08:00:01.5Z starting",
            "web-2 | 2026-09-26T08:00:03Z ready",
        ]);
        const query = (index: number) => new URL(`https://api.test${server.calls[index].path}`).searchParams;
        expect(query(1).get("since")).toBe("2026-09-26T07:00:00.000Z");
        expect(query(1).get("after")).toBeNull();
        expect(JSON.parse(query(2).get("after") ?? "")).toEqual({ "web-1": "2026-09-26T07:59:59Z" });
        expect(query(2).get("since")).toBe("2026-09-26T07:00:00.000Z");
        expect(JSON.parse(query(3).get("after") ?? "")).toEqual({
            "web-1": "2026-09-26T08:00:01Z",
            "web-2": "2026-09-26T08:00:01Z",
        });
        expect(JSON.parse(query(4).get("after") ?? "")).toEqual({ "web-2": "2026-09-26T08:00:03Z" });
    });

    it("prints every line a busy replica wrote between two polls", async () => {
        const busy = Array.from({ length: 1_000 }, (_, index) => `2026-09-26T08:00:01Z line ${index}\n`).join("");
        const replies = [[], [{ replica: "web-1", logs: busy }]];
        const { context } = setup({
            "GET /api/v1/apps/app-web/logs": () => {
                const reply = replies.shift();
                if (!reply) throw new CliError("stop");
                return appLogs(reply);
            },
        });

        await expect(run(logs, context, "web", "-f")).rejects.toThrow();

        expect(context.printed).toHaveLength(1_000);
        expect(context.printed.at(-1)).toBe("web-1 | 2026-09-26T08:00:01Z line 999");
    });

    it("follows with one JSON document per line for agents", async () => {
        let polls = 0;
        const { context } = setup({
            "GET /api/v1/apps/app-web/logs": () => {
                if (polls++ >= 1) throw new CliError("stop");
                return appLogs([{ replica: "web-1", logs: "ready\n" }]);
            },
        });
        await expect(run(logs, context, "web", "-f", "--json")).rejects.toThrow();
        expect(context.printed.map((line) => JSON.parse(line))).toEqual([
            { service: "web", replica: "web-1", line: "ready" },
        ]);
    });
});

describe("open", () => {
    it("opens a service's address or the dashboard, and prints it for agents", async () => {
        const openUrl = vi.fn(async () => true);
        const { context } = setup({}, { openUrl });
        expect((await run(open, context, "web")).text).toBe("Opened https://shop.example.com");
        expect((await run(open, context)).text).toBe("Opened https://fastploy.test/project/environment/stacks/stack");
        expect((await run(open, context, "web", "--json")).data).toEqual({ url: "https://shop.example.com" });
        expect(openUrl).toHaveBeenCalledTimes(2);
        await expect(run(open, context, "worker")).rejects.toThrow(
            "worker has no public address. A service with a port gets a generated domain unless it has public: false; domains adds your own.",
        );
        await expect(run(open, context, "db")).rejects.toThrow(
            "db has no public address. public: true in fastploy.yaml lets clients outside Fastploy connect over TLS.",
        );
    });
});
