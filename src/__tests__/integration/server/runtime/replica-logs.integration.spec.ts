import { startFakeAgent } from "@/__tests__/fake-agent.utils";
import { createPrismaTestContext, createTestProjectAndEnvironment } from "@/__tests__/prisma-test.utils";
import { runRoute } from "@/api/raw/raw-test.utils";
import { replicaLogsRoute } from "@/api/raw/replica-logs.routes";
import { handleApiV1Request } from "@/api/v1/api-index";
import { memoryKeychain, run, tempRepository, testContext } from "@/cli/cli-test.fixture";
import { logs } from "@/cli/commands/logs";
import { CliError } from "@/cli/errors";
import restApiKeyService from "@/server/auth/rest-api-key.service";
import userService from "@/server/auth/user.service";
import type { AgentLogEntry } from "@/shared/agent-protocol/v1/runtime";

const ORIGIN = "http://localhost:3850";

/** Fastploy's REST API in process, as the CLI calls it over HTTP. */
const fastploy = ((input: string | URL | Request, init?: RequestInit) =>
    handleApiV1Request(new Request(input, init))) as typeof fetch;

const entry = (time: string, log: string, stream: AgentLogEntry["stream"] = "stdout"): AgentLogEntry => ({
    time,
    stream,
    log,
});

/**
 * One container's log as the Agent keeps it (agent/internal/runtime/logs.go): the current run and the one before, read
 * as the logs stream reads them. `since` also reads what the run before wrote since then, `previous` reads that run
 * alone, and `tail` keeps the last lines.
 */
class ContainerLog {
    previous: AgentLogEntry[] = [];
    current: AgentLogEntry[] = [];

    /** The container ends and starts again under the same Replica. */
    restart() {
        this.previous = this.current;
        this.current = [];
    }

    read(query: URLSearchParams) {
        const since = query.get("since");
        const runs = query.get("previous") === "true" ? this.previous : this.current;
        const read = since && query.get("previous") !== "true" ? [...this.previous, ...runs] : runs;
        const kept = since ? read.filter(({ time }) => Date.parse(time) >= Date.parse(since)) : read;
        const tail = query.get("tail");
        return tail ? kept.slice(-Number(tail)) : kept;
    }
}

/**
 * An App's logs read through the real `GET /api/v1/apps/:appId/logs`, the dashboard's
 * `/api/replica-logs` stream and `fastploy logs --follow`, from the FakeAgent's logs streams, with the Replicas in
 * PostgreSQL naming each one's Server.
 */
describe("Replica logs from the Agent", () => {
    const ctx = createPrismaTestContext("replica-logs");
    const db = () => ctx.getDataAccess().client;
    let fake: Awaited<ReturnType<typeof startFakeAgent>> | undefined;

    beforeEach(() => {
        vi.stubEnv("BETTER_AUTH_SECRET", "replica-logs-integration-secret");
        vi.stubEnv("FP_PLATFORM_DOMAIN", "fastploy.test");
        vi.stubEnv("FP_AGENT_GATEWAY_KEY", "replica-logs-integration-gateway-key-0001");
    });
    afterEach(async () => {
        await fake?.close();
        vi.unstubAllEnvs();
    });

    /** A person's Organization with a two-Server Compute on the FakeAgent, and the App `web` with a Replica on each. */
    async function setup() {
        const { user, organization } = await userService.registerUser(
            `replica-logs-${crypto.randomUUID()}@example.com`,
            "test-password",
        );
        const compute = await db().compute.create({
            data: { organizationId: organization.id, name: "Compute", status: "READY", generation: 2 },
        });
        fake = await startFakeAgent({ computeId: compute.id, servers: 2 });
        const [first, second] = fake.servers as [(typeof fake.servers)[0], (typeof fake.servers)[0]];
        const { project, environment } = await createTestProjectAndEnvironment("Shop", organization.id, compute.id);
        const app = await db().app.create({
            data: { name: "web", projectId: project.id, environmentId: environment.id },
        });
        const other = await db().app.create({
            data: { name: "worker", projectId: project.id, environmentId: environment.id },
        });
        const replica = (id: string, serverId: string, data: object = {}) =>
            db().replica.create({
                data: { id, appId: app.id, environmentId: environment.id, serverId, phase: "RUNNING", ...data },
            });
        await replica("rweb000000001", first.id, { createdAt: new Date("2026-12-08T09:00:00Z") });
        await replica("rweb000000002", second.id, { createdAt: new Date("2026-12-08T09:00:01Z") });
        // Neither a lost Replica nor another App's is read.
        await replica("rweb000000003", second.id, { phase: "LOST" });
        await db().replica.create({
            data: {
                id: "rworker000001",
                appId: other.id,
                environmentId: environment.id,
                serverId: first.id,
                phase: "RUNNING",
            },
        });
        const key = await restApiKeyService.create(user.id, organization.id, { name: "logs" });
        const session = {
            userId: user.id,
            email: user.email,
            organizationId: organization.id,
            organizationRole: "owner",
        };
        return { first, second, project, environment, app, key, session };
    }

    const call = (key: string, path: string) =>
        handleApiV1Request(new Request(`${ORIGIN}/api/v1${path}`, { headers: { authorization: `Bearer ${key}` } }));

    it("reads each live Replica of the App from its Server's Agent, by Replica, with tail, since and after", async () => {
        const { first, second, environment, app, key } = await setup();
        const web1 = new ContainerLog();
        web1.current = [
            entry("2026-12-08T10:00:00.100Z", "booting"),
            entry("2026-12-08T10:00:01.200Z", "listening on :3000"),
            entry("2026-12-08T10:00:02.300Z", "GET / 200", "stderr"),
        ];
        const web2 = new ContainerLog();
        web2.current = [entry("2026-12-08T10:00:01.500Z", "ready")];
        first.streams.logs = (replica, query) => (replica === "rweb000000001" ? web1.read(query) : 404);
        second.streams.logs = (replica, query) => (replica === "rweb000000002" ? web2.read(query) : 404);

        const recent = await call(key, `/apps/${app.id}/logs?lines=2`);
        expect(recent.status).toBe(200);
        expect(await recent.json()).toEqual({
            appId: app.id,
            lines: 2,
            logs: [
                {
                    replica: "rweb000000001",
                    logs: "2026-12-08T10:00:01.200Z listening on :3000\n2026-12-08T10:00:02.300Z GET / 200\n",
                },
                { replica: "rweb000000002", logs: "2026-12-08T10:00:01.500Z ready\n" },
            ],
        });
        // Each Agent is asked for its own Replica, in the Environment the Replica row names.
        const asked = [...first.streamRequests, ...second.streamRequests];
        expect(asked.map(({ stream, replica, query }) => [stream, replica, Object.fromEntries(query)])).toEqual([
            ["logs", "rweb000000001", { environment: environment.id, tail: "2" }],
            ["logs", "rweb000000002", { environment: environment.id, tail: "2" }],
        ]);

        const since = await call(key, `/apps/${app.id}/logs?since=${encodeURIComponent("2026-12-08T10:00:01.300Z")}`);
        expect((await since.json()).logs).toEqual([
            { replica: "rweb000000001", logs: "2026-12-08T10:00:02.300Z GET / 200\n" },
            { replica: "rweb000000002", logs: "2026-12-08T10:00:01.500Z ready\n" },
        ]);

        // Following: every line after each named Replica's time, without the lines limit; one it does not name from
        // `since`, or from the start of its run.
        const after = encodeURIComponent(JSON.stringify({ rweb000000001: "2026-12-08T10:00:01Z" }));
        const followed = await call(key, `/apps/${app.id}/logs?lines=1&after=${after}`);
        expect((await followed.json()).logs).toEqual([
            {
                replica: "rweb000000001",
                logs: "2026-12-08T10:00:01.200Z listening on :3000\n2026-12-08T10:00:02.300Z GET / 200\n",
            },
            { replica: "rweb000000002", logs: "2026-12-08T10:00:01.500Z ready\n" },
        ]);
        expect(Object.fromEntries(first.streamRequests.at(-1)?.query ?? [])).toEqual({
            environment: environment.id,
            since: "2026-12-08T10:00:01Z",
        });
        expect(Object.fromEntries(second.streamRequests.at(-1)?.query ?? [])).toEqual({
            environment: environment.id,
        });

        // A Server that cannot be reached reads as no lines; the other Replica's still come.
        second.reachable = false;
        expect((await (await call(key, `/apps/${app.id}/logs`)).json()).logs).toEqual([
            { replica: "rweb000000001", logs: expect.stringContaining("GET / 200") },
            { replica: "rweb000000002", logs: "" },
        ]);
        const refused = await call(key, `/apps/${app.id}/logs?after=web-1`);
        expect(refused.status).toBe(422);
    });

    it("streams a Replica's logs to the dashboard, a crash loop's last run first", async () => {
        const { first, environment, session } = await setup();
        const web1 = new ContainerLog();
        web1.current = [
            entry("2026-12-08T10:00:00Z", "starting"),
            entry("2026-12-08T10:00:01Z", "Error: no DATABASE_URL"),
        ];
        web1.restart();
        web1.current = [entry("2026-12-08T10:00:11Z", "starting")];
        first.streams.logs = (_replica, query) => web1.read(query);
        await db().replica.update({
            where: { id: "rweb000000001" },
            data: { phase: "BACKOFF", restarts: 3, lastExitCode: 1, lastExitOutput: "Error: no DATABASE_URL" },
        });
        const stream = (body: object) =>
            runRoute(replicaLogsRoute, session, {
                request: new Request(`${ORIGIN}/api/replica-logs`, { method: "POST" }),
                body: { linesCount: 100, ...body },
            });

        const response = await stream({ replicaId: "rweb000000001" });
        expect(response.status).toBe(200);
        expect(await eventText(response)).toBe(
            "[Fastploy] Replica rweb000000001 exited with code 1 after 3 restarts and keeps restarting. Output of its last run:\n" +
                "2026-12-08T10:00:00Z starting\n2026-12-08T10:00:01Z Error: no DATABASE_URL\n" +
                "2026-12-08T10:00:11Z starting\n",
        );
        expect(first.streamRequests.map(({ query }) => Object.fromEntries(query))).toEqual([
            { environment: environment.id, previous: "true", tail: "100" },
            { environment: environment.id, tail: "100", follow: "true" },
        ]);

        // From a time, the follow starts there and skips the notice.
        first.streamRequests.length = 0;
        const resumed = await stream({ replicaId: "rweb000000001", sinceTime: "2026-12-08T10:00:05.000Z" });
        expect(await eventText(resumed)).toBe("2026-12-08T10:00:11Z starting\n");
        expect(Object.fromEntries(first.streamRequests[0]?.query ?? [])).toEqual({
            environment: environment.id,
            since: "2026-12-08T10:00:05.000Z",
            follow: "true",
        });
        expect((await stream({ replicaId: "rmissing00001" })).status).toBe(404);
        // A person of another Organization reads no Replica of this one.
        const stranger = await userService.registerUser(`stranger-${crypto.randomUUID()}@example.com`, "test-password");
        const refused = await runRoute(
            replicaLogsRoute,
            { ...session, userId: stranger.user.id, organizationId: stranger.organization.id },
            {
                request: new Request(`${ORIGIN}/api/replica-logs`, { method: "POST" }),
                body: { replicaId: "rweb000000001", linesCount: 100 },
            },
        );
        expect(refused.status).toBe(403);
        expect(first.streamRequests).toHaveLength(1);
    });

    it("follows with fastploy logs --follow, each line once and named by its Replica across a restart", async () => {
        const { first, second, project, environment, app, key } = await setup();
        const stack = await db().stack.create({
            data: {
                organizationId: project.organizationId,
                projectId: project.id,
                environmentId: environment.id,
                name: "shop",
                configurationMode: "FILE",
                sourceType: "GITHUB",
            },
        });
        await db().stackMember.create({ data: { stackId: stack.id, serviceName: "web", appId: app.id } });
        const web1 = new ContainerLog();
        web1.current = [entry("2026-12-08T10:00:00.250Z", "booting"), entry("2026-12-08T10:00:01.500Z", "ready")];
        first.streams.logs = (_replica, query) => web1.read(query);
        second.streams.logs = () => [];
        // What happens on the Server between two polls of the CLI; it stops after the last.
        const between = [
            () => {
                web1.current.push(entry("2026-12-08T10:00:01.750Z", "panic: nil map"));
                web1.restart();
                web1.current.push(entry("2026-12-08T10:00:03.100Z", "booting"));
            },
            () => web1.current.push(entry("2026-12-08T10:00:04Z", "ready")),
        ];
        const { root } = tempRepository({ projectId: project.id, environmentId: environment.id, stackId: stack.id });
        const context = testContext({
            cwd: root,
            origin: ORIGIN,
            fetch: fastploy,
            keychain: memoryKeychain({ [ORIGIN]: key }),
            sleep: async () => {
                const next = between.shift();
                if (!next) throw new CliError("stop");
                next();
            },
        });

        await expect(run(logs, context, "web", "--follow")).rejects.toThrow("stop");

        expect(context.printed).toEqual([
            "rweb000000001 | 2026-12-08T10:00:00.250Z booting",
            "rweb000000001 | 2026-12-08T10:00:01.500Z ready",
            "rweb000000001 | 2026-12-08T10:00:01.750Z panic: nil map",
            "rweb000000001 | 2026-12-08T10:00:03.100Z booting",
            "rweb000000001 | 2026-12-08T10:00:04Z ready",
        ]);
        // The polls after the first resume each Replica from the second of its last line, which reads the run
        // before the restart again: the cursor drops what was printed.
        expect(first.streamRequests.map(({ query }) => query.get("since"))).toEqual([
            null,
            "2026-12-08T10:00:01Z",
            "2026-12-08T10:00:03Z",
        ]);
    });

    it("follows a Replica a deploy replaced to its last line, once, then leaves it", async () => {
        const { first, second, project, environment, app, key, session } = await setup();
        const stack = await db().stack.create({
            data: {
                organizationId: project.organizationId,
                projectId: project.id,
                environmentId: environment.id,
                name: "shop",
                configurationMode: "FILE",
                sourceType: "GITHUB",
            },
        });
        await db().stackMember.create({ data: { stackId: stack.id, serviceName: "web", appId: app.id } });
        const old = new ContainerLog();
        old.current = [entry("2026-12-08T10:00:00Z", "ready")];
        const next = new ContainerLog();
        first.streams.logs = (replica, query) =>
            replica === "rweb000000001" ? old.read(query) : replica === "rweb000000004" ? next.read(query) : 404;
        second.streams.logs = () => [];
        const between = [
            // The deploy starts the next Replica and stops the old one, which says so on its way down.
            async () => {
                await db().replica.create({
                    data: {
                        id: "rweb000000004",
                        appId: app.id,
                        environmentId: environment.id,
                        serverId: first.id,
                        phase: "RUNNING",
                    },
                });
                await db().replica.update({ where: { id: "rweb000000001" }, data: { desiredState: "STOP" } });
                next.current.push(entry("2026-12-08T10:00:02Z", "booting"));
                old.current.push(entry("2026-12-08T10:00:02.500Z", "SIGTERM received, draining"));
            },
            // The rollout finishes and deletes it; its last line comes after.
            async () => {
                await db().replica.delete({ where: { id: "rweb000000001" } });
                old.current.push(entry("2026-12-08T10:00:05Z", "bye"));
            },
            async () => {},
            // Ten minutes later the list lets it go.
            async () => {
                await db().removedReplica.updateMany({ data: { removedAt: new Date(Date.now() - 11 * 60_000) } });
            },
        ];
        const { root } = tempRepository({ projectId: project.id, environmentId: environment.id, stackId: stack.id });
        const context = testContext({
            cwd: root,
            origin: ORIGIN,
            fetch: fastploy,
            keychain: memoryKeychain({ [ORIGIN]: key }),
            sleep: async () => {
                const step = between.shift();
                if (!step) throw new CliError("stop");
                await step();
            },
        });

        await expect(run(logs, context, "web", "--follow")).rejects.toThrow("stop");

        expect(context.printed).toEqual([
            "rweb000000001 | 2026-12-08T10:00:00Z ready",
            "rweb000000001 | 2026-12-08T10:00:02.500Z SIGTERM received, draining",
            "rweb000000004 | 2026-12-08T10:00:02Z booting",
            "rweb000000001 | 2026-12-08T10:00:05Z bye",
        ]);
        // Read on each poll until the list let it go, from the second of its last printed line.
        expect(
            first.streamRequests
                .filter(({ replica }) => replica === "rweb000000001")
                .map(({ query }) => query.get("since")),
        ).toEqual([null, "2026-12-08T10:00:00Z", "2026-12-08T10:00:02Z", "2026-12-08T10:00:05Z"]);

        // While it is listed, the dashboard streams it too.
        await db().removedReplica.updateMany({ data: { removedAt: new Date() } });
        const streamed = await runRoute(replicaLogsRoute, session, {
            request: new Request(`${ORIGIN}/api/replica-logs`, { method: "POST" }),
            body: { replicaId: "rweb000000001", linesCount: 1 },
        });
        expect(await eventText(streamed)).toBe("2026-12-08T10:00:05Z bye\n");
    });
});

/** The text a Server-Sent Events response carried, its `data:` events joined. */
async function eventText(response: Response) {
    const text = await response.text();
    return [...text.matchAll(/^data: (.*)$/gm)].map(([, json]) => JSON.parse(json ?? "") as string).join("");
}
