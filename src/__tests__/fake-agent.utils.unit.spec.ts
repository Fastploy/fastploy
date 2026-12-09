import { createHash } from "node:crypto";
import WebSocket from "ws";
import { protocolV1Fixture } from "@/__tests__/agent-protocol.utils";
import { FakeRuntimeJournal, FakeServer, startFakeGateway } from "@/__tests__/fake-agent.utils";
import { type AgentWorkItem, agentWorkZodModel } from "@/shared/agent-protocol/v1/index";
import {
    type AgentContainerStatus,
    type AgentRuntimeReport,
    agentRuntimeReportZodModel,
} from "@/shared/agent-protocol/v1/runtime";

const GATEWAY_KEY = "fake-agent-unit-gateway-key-0000000000001";
const SERVER_ID = "0a1b2c3d-0000-4000-8000-000000000001";
const auth = { authorization: `Bearer ${GATEWAY_KEY}` };
const snapshot = protocolV1Fixture<AgentRuntimeReport>("report.runtime.snapshot.json");
const [web, api] = snapshot.containers as [AgentContainerStatus, AgentContainerStatus];
/** A work item of the fixture of `kind`, with its own ID and revision. */
const item = (kind: string, revision: string | null): AgentWorkItem =>
    agentWorkZodModel.parse({ ...protocolV1Fixture<object>(`work.${kind}.json`), id: crypto.randomUUID(), revision });

describe("FakeRuntimeJournal", () => {
    it("numbers events within its epoch and builds batches a spec can send in any order", () => {
        const journal = new FakeRuntimeJournal();
        const first = journal.events([{ replica: web.id, container: web }]);
        const second = journal.events([
            { replica: api.id, container: api },
            { replica: web.id, container: null },
        ]);

        expect(agentRuntimeReportZodModel.parse(first)).toMatchObject({ kind: "events", sequence: 1 });
        expect(second.events.map(({ sequence, container }) => [sequence, container?.id ?? null])).toEqual([
            [2, api.id],
            [3, null],
        ]);
        expect(second.epoch).toBe(first.epoch);
        expect(journal.snapshot()).toMatchObject({ kind: "snapshot", sequence: 3, containers: [api] });
        const heartbeat = journal.heartbeat();
        expect(heartbeat).toMatchObject({ kind: "heartbeat", sequence: 3, digest: second.digest, containers: [] });
        expect(heartbeat.digest).toBe(
            createHash("sha256")
                .update(JSON.stringify([api]))
                .digest("hex"),
        );

        journal.restart();
        expect(journal.heartbeat()).toMatchObject({ sequence: 0 });
        expect(journal.epoch).not.toBe(first.epoch);
    });
});

describe("the fake gateway", () => {
    let gateway: Awaited<ReturnType<typeof startFakeGateway>>;
    let server: FakeServer;

    beforeEach(async () => {
        vi.stubEnv("FP_AGENT_GATEWAY_KEY", GATEWAY_KEY);
        gateway = await startFakeGateway();
        server = gateway.add(new FakeServer(SERVER_ID));
    });
    afterEach(async () => {
        await gateway.close();
        vi.unstubAllEnvs();
    });

    const push = (work: AgentWorkItem, headers: Record<string, string> = auth) =>
        fetch(`${gateway.url}/server/${SERVER_ID}/agent/v1/work`, {
            method: "POST",
            headers,
            body: JSON.stringify(work),
        });

    it("records each item pushed and answers it from its journal, documents applied and operations running", async () => {
        const document = item("security.desired", "4");
        const operation = item("security.report", null);

        expect(await (await push(document)).json()).toMatchObject({
            workId: document.id,
            state: "SUCCEEDED",
            data: { sshPasswordKept: false },
        });
        expect(await (await push(operation)).json()).toMatchObject({
            workId: operation.id,
            state: "RUNNING",
            data: null,
        });
        server.answer = () => ({ state: "FAILED" });
        // Delivered again: answered from the journal, not the new answer.
        expect(await (await push(operation)).json()).toMatchObject({ state: "RUNNING" });

        expect(server.received.map(({ id }) => id)).toEqual([document.id, operation.id, operation.id]);
        expect(server.documents("security.desired")).toEqual([document]);
        expect(server.latest("security.desired")?.revision).toBe("4");
        expect(server.operations()).toEqual([operation, operation]);
    });

    it("refuses an item when scripted to, a request without the gateway key, and a Server it does not hold", async () => {
        server.answer = () => 409;
        expect((await push(item("security.report", null))).status).toBe(409);
        expect((await push(item("security.report", null), {})).status).toBe(401);
        server.reachable = false;
        expect((await push(item("security.report", null))).status).toBe(503);
    });

    it("serves logs as JSON lines and archives as gzip, or the status scripted", async () => {
        const entry = { time: "2026-12-07T10:00:00Z", stream: "stdout" as const, log: "listening" };
        server.streams.logs = (replica) => (replica === "r-web" ? [entry, entry] : 404);
        server.streams.archive = (_replica, path) => (path === "/app" ? new Uint8Array([0x1f, 0x8b]) : 409);
        const stream = (path: string) =>
            fetch(`${gateway.url}/server/${SERVER_ID}/agent/v1/runtime/containers/${path}`, { headers: auth });

        const logs = await stream("r-web/logs?environment=env-1&tail=2");
        expect(
            (await logs.text())
                .trim()
                .split("\n")
                .map((line) => JSON.parse(line)),
        ).toEqual([entry, entry]);
        expect((await stream("r-gone/logs?environment=env-1")).status).toBe(404);
        const archive = await stream("r-web/archive?environment=env-1&path=%2Fapp");
        expect(archive.headers.get("content-type")).toBe("application/gzip");
        expect(new Uint8Array(await archive.arrayBuffer())).toEqual(new Uint8Array([0x1f, 0x8b]));
        expect((await stream("r-web/archive?environment=env-1&path=%2Fetc")).status).toBe(409);
        expect(server.streamRequests.map(({ stream, replica, query }) => [stream, replica, query.get("tail")])).toEqual(
            [
                ["logs", "r-web", "2"],
                ["logs", "r-gone", null],
                ["archive", "r-web", null],
                ["archive", "r-web", null],
            ],
        );
    });

    it("runs a scripted exec over the WebSocket, its output and exit on their channels", async () => {
        server.streams.exec = (_replica, request, output) => {
            output.stdout(request.command.join(" "));
            output.stderr("warning");
            return { code: 3, signal: null, oomKilled: false, error: null };
        };
        const socket = new WebSocket(
            `${gateway.url.replace("http", "ws")}/server/${SERVER_ID}/agent/v1/runtime/containers/r-web/exec`,
            {
                headers: auth,
            },
        );
        const frames: [number, string][] = [];
        socket.on("message", (raw: Buffer) => frames.push([raw[0] ?? -1, raw.subarray(1).toString()]));
        await new Promise((resolve) => socket.once("open", resolve));
        socket.send(
            JSON.stringify({
                environment: "env-1",
                command: ["echo", "hi"],
                tty: false,
                stdin: false,
                columns: 0,
                rows: 0,
                timeoutSeconds: null,
            }),
        );
        await new Promise((resolve) => socket.once("close", resolve));

        expect(frames).toEqual([
            [1, "echo hi"],
            [2, "warning"],
            [3, JSON.stringify({ code: 3, signal: null, oomKilled: false, error: null })],
        ]);
        expect(server.streamRequests[0]).toMatchObject({ stream: "exec", replica: "r-web" });
    });
});
