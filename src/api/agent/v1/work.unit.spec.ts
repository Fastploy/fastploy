import { gunzipSync, gzipSync } from "node:zlib";
import { protocolV1Fixture } from "@/__tests__/agent-protocol.utils";

const mocks = vi.hoisted(() => ({
    authenticate: vi.fn(),
    pending: vi.fn(),
    record: vi.fn(),
    recordUnreadable: vi.fn(),
    storeReport: vi.fn(),
    recordFacts: vi.fn(),
    countryRangesFor: vi.fn(),
    recordAnswers: vi.fn(),
    recordMeshReport: vi.fn(),
    recordStorageReport: vi.fn(),
}));
vi.mock("@/server/compute/server-reachability.service", () => ({ default: { recordAnswers: mocks.recordAnswers } }));
vi.mock("@/server/compute/server-mesh.service", () => ({ default: { recordReport: mocks.recordMeshReport } }));
vi.mock("@/server/compute/server-storage.service", () => ({ default: { recordReport: mocks.recordStorageReport } }));
vi.mock("@/server/compute/agent-request.service", async (importOriginal) => ({
    ...(await importOriginal<object>()),
    default: { authenticate: mocks.authenticate },
}));
vi.mock("@/server/compute/agent-work.service", () => ({
    default: { pending: mocks.pending, record: mocks.record, recordUnreadable: mocks.recordUnreadable },
}));
vi.mock("@/server/compute/server-security.service", () => ({ default: { storeReport: mocks.storeReport } }));
vi.mock("@/server/compute/agent-session.service", () => ({ default: { recordFacts: mocks.recordFacts } }));
vi.mock("@/server/compute/traffic-blocking.service", () => ({
    default: { countryRangesFor: mocks.countryRangesFor },
}));

import { AgentRequestRefusedError } from "@/server/compute/agent-request.service";
import { handleAgentV1Request } from "./index";

const server = {
    id: "4b7c2a10-8d3e-4f6a-9b21-5c0d7e8f9a12",
    computeId: "compute-1",
    name: "home-vm-2",
    protocolVersion: 1,
};
const HASH = "9b8a7c6d5e4f30211f0e9d8c7b6a59483726150f1e2d3c4b5a69788796a5b4c3";

function request(method: string, path: string, body?: unknown) {
    return new Request(`https://app.test/api/agent${path}`, {
        method,
        headers: { "content-type": "application/json" },
        body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    });
}

async function send(method: string, path: string, body?: unknown) {
    const response = await handleAgentV1Request(request(method, path, body));
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null, headers: response.headers };
}

describe("protocol 1's work, results, reports and artifacts", () => {
    beforeEach(() => {
        vi.resetAllMocks();
        mocks.authenticate.mockResolvedValue(server);
    });

    it("answers the Server's pending work as work-list.json", async () => {
        const list = protocolV1Fixture<{ work: unknown[] }>("work-list.json");
        mocks.pending.mockResolvedValue(list.work);
        const answered = await send("GET", "/v1/work");
        expect([answered.status, answered.body]).toEqual([200, list]);
        expect(answered.headers.get("cache-control")).toBe("no-store");
        expect(mocks.pending).toHaveBeenCalledWith(server.id);
        expect(mocks.authenticate).toHaveBeenCalledWith(expect.any(Request), new Uint8Array());
    });

    it("refuses a signed request the API refuses, and a Server whose session agreed no protocol it serves", async () => {
        mocks.authenticate.mockRejectedValueOnce(new AgentRequestRefusedError("signature"));
        expect(await send("GET", "/v1/work")).toMatchObject({
            status: 401,
            body: { error: "The signed request is refused." },
        });
        for (const protocolVersion of [null, 0, 2]) {
            mocks.authenticate.mockResolvedValueOnce({ ...server, protocolVersion });
            expect(await send("POST", "/v1/results", protocolV1Fixture("result.json"))).toMatchObject({
                status: 403,
                body: { error: "The control plane does not serve this Agent's protocol. Update the Agent." },
            });
        }
        mocks.authenticate.mockResolvedValueOnce({ ...server, protocolVersion: null });
        expect((await send("POST", "/v1/reports/security", protocolV1Fixture("report.security.json"))).status).toBe(
            403,
        );
        mocks.authenticate.mockResolvedValueOnce({ ...server, protocolVersion: null });
        expect((await send("GET", `/v1/artifacts/country-ranges.${HASH}`)).status).toBe(403);
        expect(mocks.pending).not.toHaveBeenCalled();
        expect(mocks.record).not.toHaveBeenCalled();
        expect(mocks.storeReport).not.toHaveBeenCalled();
        expect(mocks.countryRangesFor).not.toHaveBeenCalled();
    });

    it("records a result, and refuses an unknown item, data of another kind and a body the schema refuses", async () => {
        const result = protocolV1Fixture("result.security.keyRemoval.json");
        mocks.record.mockResolvedValueOnce("recorded");
        expect(await send("POST", "/v1/results", result)).toMatchObject({
            status: 200,
            body: protocolV1Fixture("recorded.json"),
        });
        expect(mocks.record).toHaveBeenCalledWith(server.id, result);
        mocks.record.mockResolvedValueOnce("unknown");
        expect(await send("POST", "/v1/results", result)).toMatchObject({
            status: 404,
            body: { error: "This Server has no such work." },
        });
        mocks.record.mockResolvedValueOnce("invalid");
        expect((await send("POST", "/v1/results", result)).status).toBe(400);
        expect((await send("POST", "/v1/results", { ...(result as object), extra: 1 })).status).toBe(400);
        expect((await send("POST", "/v1/results", "{")).status).toBe(400);
        const large = { ...(result as object), output: "x".repeat(330 * 1024) };
        expect((await send("POST", "/v1/results", large)).status).toBe(413);
        expect(mocks.record).toHaveBeenCalledTimes(3);
    });

    it("hands a result it cannot read that names its item to the item, which fails unless it still runs", async () => {
        const result = protocolV1Fixture<Record<string, unknown>>("result.json");
        expect((await send("POST", "/v1/results", { ...result, extra: 1 })).status).toBe(400);
        expect(mocks.recordUnreadable).toHaveBeenCalledWith(server.id, result.workId, "FAILED");
        expect((await send("POST", "/v1/results", { ...result, state: "BROKEN", output: 7 })).status).toBe(400);
        expect(mocks.recordUnreadable).toHaveBeenLastCalledWith(server.id, result.workId, undefined);
        await send("POST", "/v1/results", { ...result, state: "RUNNING", output: 7 });
        expect(mocks.recordUnreadable).toHaveBeenLastCalledWith(server.id, result.workId, "RUNNING");
        mocks.recordUnreadable.mockClear();
        await send("POST", "/v1/results", { ...result, workId: "not-a-work-id", extra: 1 });
        await send("POST", "/v1/results", "{");
        expect(mocks.recordUnreadable).not.toHaveBeenCalled();
        expect(mocks.record).not.toHaveBeenCalled();
    });

    it("stores a security report as today's, and refuses one the schema refuses", async () => {
        const report = protocolV1Fixture<Record<string, unknown>>("report.security.json");
        expect(await send("POST", "/v1/reports/security", report)).toMatchObject({ status: 200 });
        const [reporter, stored] = mocks.storeReport.mock.calls[0] ?? [];
        expect(reporter).toEqual(server);
        expect(stored.collectedAt).toEqual(new Date(report.collectedAt as string));
        const { firewall, ...withoutFirewall } = report;
        expect(firewall).toBeDefined();
        expect((await send("POST", "/v1/reports/security", withoutFirewall)).status).toBe(400);
        const large = { ...report, padding: "x".repeat(520 * 1024) };
        expect((await send("POST", "/v1/reports/security", large)).status).toBe(413);
        expect(mocks.storeReport).toHaveBeenCalledOnce();
    });

    it("keeps the architecture a facts report names", async () => {
        const facts = protocolV1Fixture<Record<string, unknown>>("report.facts.json");
        expect((await send("POST", "/v1/reports/facts", facts)).status).toBe(200);
        expect(mocks.recordFacts).toHaveBeenCalledWith(server.id, facts);
        expect((await send("POST", "/v1/reports/facts", { ...facts, arch: "riscv64" })).status).toBe(400);
        expect(mocks.recordFacts).toHaveBeenCalledOnce();
    });

    it("takes a mesh report: the probe's nonces as answers, then the handshakes", async () => {
        const report = protocolV1Fixture<{ probes: { nonce: string }[] }>("report.mesh.json");
        const order: string[] = [];
        mocks.recordAnswers.mockImplementation(async () => order.push("answers"));
        mocks.recordMeshReport.mockImplementation(async () => order.push("report"));
        expect(await send("POST", "/v1/reports/mesh", report)).toMatchObject({
            status: 200,
            body: { status: "recorded" },
        });
        expect(mocks.recordAnswers).toHaveBeenCalledWith(
            server.id,
            report.probes.map(({ nonce }) => nonce),
        );
        expect(mocks.recordMeshReport).toHaveBeenCalledWith(server.id, report);
        expect(order).toEqual(["answers", "report"]);
        expect((await send("POST", "/v1/reports/mesh", { ...report, revertedSwaps: [] })).status).toBe(400);
        expect((await send("POST", "/v1/reports/mesh", { ...report, padding: "x".repeat(65 * 1024) })).status).toBe(
            413,
        );
        mocks.authenticate.mockRejectedValueOnce(new AgentRequestRefusedError("signature"));
        expect((await send("POST", "/v1/reports/mesh", report)).status).toBe(401);
        expect(mocks.recordMeshReport).toHaveBeenCalledOnce();
    });

    it("takes a storage report, every image and orphan in it", async () => {
        const report = protocolV1Fixture<{ volumes: { id: string }[] }>("report.storage.json");
        expect(await send("POST", "/v1/reports/storage", report)).toMatchObject({
            status: 200,
            body: { status: "recorded" },
        });
        expect(mocks.recordStorageReport).toHaveBeenCalledWith(server.id, report);
        const unsafe = { ...report, volumes: [{ ...report.volumes[0], id: "../escape" }] };
        expect((await send("POST", "/v1/reports/storage", unsafe)).status).toBe(400);
        expect(mocks.recordStorageReport).toHaveBeenCalledOnce();
    });

    it("serves the country ranges of the Server's desired state, and nothing else", async () => {
        const ranges = protocolV1Fixture("artifact.country-ranges.json");
        mocks.countryRangesFor.mockImplementation(async (computeId: string, hash: string) =>
            computeId === server.computeId && hash === HASH ? gzipSync(JSON.stringify(ranges)) : undefined,
        );
        const response = await handleAgentV1Request(request("GET", `/v1/artifacts/country-ranges.${HASH}`));
        expect(response.status).toBe(200);
        expect(response.headers.get("content-encoding")).toBe("gzip");
        expect(JSON.parse(gunzipSync(Buffer.from(await response.arrayBuffer())).toString())).toEqual(ranges);
        for (const path of [
            `/v1/artifacts/country-ranges.${"0".repeat(64)}`,
            "/v1/artifacts/agent.1.0.0.amd64",
            `/v1/artifacts/country-ranges.${HASH}/x`,
            "/v1/artifacts/",
        ]) {
            expect((await send("GET", path)).status, path).toBe(404);
        }
    });

    it("knows no report, method or path protocol 1 has not built yet", async () => {
        for (const [method, path] of [
            ["POST", "/v1/reports/escrow"],
            ["POST", "/v1/work"],
            ["GET", "/v1/results"],
            ["POST", `/v1/artifacts/country-ranges.${HASH}`],
        ] as const) {
            expect((await send(method, path, method === "POST" ? {} : undefined)).status, `${method} ${path}`).toBe(
                404,
            );
        }
        expect(mocks.authenticate).not.toHaveBeenCalled();
    });
});
