import { EventEmitter } from "node:events";

const mocks = vi.hoisted(() => ({
    nodeFindMany: vi.fn(),
    nodeFindUniqueOrThrow: vi.fn(),
    nodeUpdate: vi.fn(),
    nodeUpdateMany: vi.fn(),
    session: vi.fn(),
    neighbours: vi.fn(),
    claim: vi.fn(),
    probeCreateMany: vi.fn(),
    probeUpdateMany: vi.fn(),
    probeFindMany: vi.fn(),
    work: vi.fn(),
    deliver: vi.fn(),
    replan: vi.fn(),
    events: [] as string[],
    sent: [] as { payload: Buffer; port: number; address: string }[],
    connects: [] as { host: string; port: number }[],
    open: new Set<number>(),
}));

vi.mock("../adapters/db.client", () => ({
    default: {
        client: {
            computeNode: {
                findMany: mocks.nodeFindMany,
                findUniqueOrThrow: mocks.nodeFindUniqueOrThrow,
                update: mocks.nodeUpdate,
                updateMany: mocks.nodeUpdateMany,
            },
            agentSession: { findFirst: mocks.session, findMany: mocks.neighbours },
            agentWork: { findFirst: mocks.work },
            serverReachabilityProbe: {
                createMany: mocks.probeCreateMany,
                updateMany: mocks.probeUpdateMany,
                findMany: mocks.probeFindMany,
            },
            $queryRaw: mocks.claim,
        },
    },
}));
vi.mock("./server-mesh.service", async (importOriginal) => ({
    ...(await importOriginal<typeof import("./server-mesh.service")>()),
    default: { replan: mocks.replan },
}));
vi.mock("./agent-work.service", () => ({ default: { deliver: mocks.deliver } }));
vi.mock("node:dgram", () => ({
    createSocket: () => ({
        once: vi.fn(),
        close: vi.fn(),
        send: (payload: Buffer, port: number, address: string, done: (error?: Error) => void) => {
            mocks.events.push(`send ${address}`);
            mocks.sent.push({ payload, port, address });
            done();
        },
    }),
}));
vi.mock("node:net", async (importOriginal) => ({
    ...(await importOriginal<typeof import("node:net")>()),
    connect: ({ host, port }: { host: string; port: number }) => {
        mocks.connects.push({ host, port });
        const socket = Object.assign(new EventEmitter(), { destroy: vi.fn() });
        queueMicrotask(() => socket.emit(mocks.open.has(port) ? "connect" : "error", new Error("refused")));
        return socket;
    },
}));

import serverReachabilityService from "./server-reachability.service";

const NOW = new Date("2026-12-03T10:00:00Z");
const server = {
    id: "server-1",
    computeId: "compute-1",
    observedPublicIpv4: "51.83.12.7",
    capabilities: ["mesh", "mesh.probe"],
    reachabilityCheckedAt: null,
};

beforeEach(() => {
    vi.resetAllMocks();
    mocks.events.length = 0;
    mocks.sent.length = 0;
    mocks.connects.length = 0;
    mocks.open = new Set([443]);
    mocks.session.mockResolvedValue({ address: "51.83.12.7" });
    mocks.claim.mockResolvedValue([{ address: "claimed" }]);
    mocks.deliver.mockImplementation(async () => {
        mocks.events.push("deliver");
    });
    mocks.work.mockResolvedValue({ state: "SUCCEEDED" });
    mocks.nodeUpdateMany.mockResolvedValue({ count: 1 });
    mocks.nodeFindUniqueOrThrow.mockResolvedValue({ computeId: "compute-1", reachability: null, endpoints: null });
    serverReachabilityService.announceWaitMs = 50;
    vi.unstubAllEnvs();
});

const nonceOf = (index = 0) => mocks.sent[index]?.payload.subarray(8).toString("base64url");

describe("a probe round", () => {
    it("tells the Agent the nonces first, and sends them only once it took them", async () => {
        await serverReachabilityService.probe(server, NOW);
        expect(mocks.events).toEqual(["deliver", "send 51.83.12.7"]);
        const [datagram] = mocks.sent;
        expect(datagram?.port).toBe(51820);
        expect(datagram?.payload.subarray(0, 8).toString("ascii")).toBe("FPPROBE1");
        expect(datagram?.payload).toHaveLength(24);
        expect(nonceOf()).toMatch(/^[A-Za-z0-9_-]{22}$/);
        // Each Server's datagrams are its own rows, by nonce: another Server behind the address never replaces them.
        expect(mocks.probeCreateMany).toHaveBeenCalledWith({
            data: [{ nonce: nonceOf(), address: "51.83.12.7", serverId: "server-1", sentAt: NOW }],
        });
        expect(mocks.work).toHaveBeenCalledWith(
            expect.objectContaining({
                where: { serverId: "server-1", kind: "mesh.probe", source: `round:${NOW.toISOString()}` },
            }),
        );
        expect(mocks.connects).toEqual([
            { host: "51.83.12.7", port: 80 },
            { host: "51.83.12.7", port: 443 },
        ]);
        expect(mocks.probeUpdateMany).toHaveBeenCalledWith({
            where: { nonce: nonceOf() },
            data: { tcp80: false, tcp443: true },
        });
        expect(mocks.nodeUpdate).toHaveBeenCalledWith({
            where: { id: "server-1" },
            data: { reachabilityCheckedAt: NOW, reachabilityRoundAt: NOW },
        });
    });

    it("sends nothing the Agent was not told of: without a session the round goes unanswered", async () => {
        mocks.work.mockResolvedValue({ state: "PENDING" });
        mocks.session.mockResolvedValue(null);
        await serverReachabilityService.probe(server, NOW);
        expect(mocks.events).toEqual(["deliver"]);
        expect(mocks.sent).toEqual([]);
        expect(mocks.nodeUpdate).toHaveBeenCalledTimes(1);
        expect(mocks.nodeUpdate).toHaveBeenCalledWith({
            where: { id: "server-1" },
            data: { reachabilityCheckedAt: NOW, reachabilityRoundAt: NOW },
        });
    });

    it("does not count a round the Agent did not take while its session is open: it is tried again next minute", async () => {
        const before = new Date(NOW.getTime() - 6 * 60_000);
        mocks.work.mockResolvedValue({ state: "PENDING" });
        await serverReachabilityService.probe({ ...server, reachabilityCheckedAt: before }, NOW);
        expect(mocks.sent).toEqual([]);
        expect(mocks.nodeUpdate).toHaveBeenLastCalledWith({
            where: { id: "server-1" },
            data: { reachabilityCheckedAt: before, reachabilityRoundAt: null },
        });
    });

    it("probes an older Agent, which names mesh but not mesh.probe, without announcing the nonces", async () => {
        await serverReachabilityService.probe({ ...server, capabilities: ["mesh", "mesh.hub"] }, NOW);
        expect(mocks.events).toEqual(["send 51.83.12.7"]);
        expect(mocks.deliver).not.toHaveBeenCalled();
    });

    it("probes a Server only at the addresses Cloudflare saw, never one it reports", async () => {
        mocks.session.mockResolvedValue({ address: "51.83.12.8" });
        await serverReachabilityService.probe(server, NOW);
        expect(mocks.sent.map(({ address }) => address)).toEqual(["51.83.12.7", "51.83.12.8"]);
        expect(mocks.nodeFindMany).not.toHaveBeenCalled();
    });

    it("never probes a private or reserved address: such a Server is NAT at once", async () => {
        mocks.session.mockResolvedValue({ address: "10.0.0.5" });
        await serverReachabilityService.probe({ ...server, observedPublicIpv4: "198.18.0.5" }, NOW);
        expect(mocks.sent).toEqual([]);
        expect(mocks.claim).not.toHaveBeenCalled();
        expect(mocks.nodeUpdate).toHaveBeenCalledWith({
            where: { id: "server-1" },
            data: {
                reachability: "NAT",
                endpoints: { public: null, lan: [] },
                reachabilityCheckedAt: NOW,
                reachabilityMisses: 0,
                reachabilityRoundAt: null,
            },
        });
        expect(mocks.replan).toHaveBeenCalledWith("compute-1", NOW);
    });

    it("probes the drill's range only where FP_REACHABILITY_ALLOW opens it", async () => {
        vi.stubEnv("FP_REACHABILITY_ALLOW", "198.18.0.0/15");
        mocks.session.mockResolvedValue(null);
        await serverReachabilityService.probe({ ...server, observedPublicIpv4: "198.18.0.5" }, NOW);
        expect(mocks.sent.map(({ address }) => address)).toEqual(["198.18.0.5"]);
    });

    it("sends nothing to an address probed in the last minute, and tries the Server again later", async () => {
        mocks.claim.mockResolvedValue([]);
        await serverReachabilityService.probe(server, NOW);
        expect(mocks.sent).toEqual([]);
        expect(mocks.probeCreateMany).not.toHaveBeenCalled();
        expect(mocks.nodeUpdate).not.toHaveBeenCalled();
    });
});

describe("the answers", () => {
    const answered = (addresses: string[]) =>
        mocks.probeFindMany.mockResolvedValue(addresses.map((address) => ({ address })));

    it("makes the Server PUBLIC at the address its own nonce was sent to, its misses forgotten", async () => {
        answered(["51.83.12.7"]);
        await serverReachabilityService.recordAnswers("server-1", ["q8Zt3vN1xR5bL0wK7mJ2cA"], NOW);
        expect(mocks.probeFindMany).toHaveBeenCalledWith(
            expect.objectContaining({ where: { serverId: "server-1", nonce: { in: ["q8Zt3vN1xR5bL0wK7mJ2cA"] } } }),
        );
        expect(mocks.nodeUpdate).toHaveBeenCalledWith({
            where: { id: "server-1" },
            data: {
                reachability: "PUBLIC",
                endpoints: { public: "51.83.12.7:51820", lan: [] },
                reachabilityMisses: 0,
                reachabilityRoundAt: null,
            },
        });
        expect(mocks.replan).toHaveBeenCalledWith("compute-1", NOW);
    });

    it("keeps the public endpoint it has when two addresses answer, else takes the lowest", async () => {
        mocks.nodeFindUniqueOrThrow.mockResolvedValue({
            computeId: "compute-1",
            reachability: "PUBLIC",
            endpoints: { public: "51.83.12.8:51820", lan: [] },
        });
        answered(["51.83.12.7", "51.83.12.8"]);
        await serverReachabilityService.recordAnswers("server-1", ["a", "b"], NOW);
        expect(mocks.nodeUpdate).toHaveBeenCalledWith(
            expect.objectContaining({
                data: expect.objectContaining({ endpoints: { public: "51.83.12.8:51820", lan: [] } }),
            }),
        );
        expect(mocks.replan).not.toHaveBeenCalled();
        mocks.nodeFindUniqueOrThrow.mockResolvedValue({ computeId: "compute-1", reachability: null, endpoints: null });
        answered(["51.83.12.9", "51.83.12.7"]);
        await serverReachabilityService.recordAnswers("server-1", ["a", "b"], NOW);
        expect(mocks.nodeUpdate).toHaveBeenLastCalledWith(
            expect.objectContaining({
                data: expect.objectContaining({ endpoints: { public: "51.83.12.7:51820", lan: [] } }),
            }),
        );
    });

    it("ignores a nonce that was not sent to this Server", async () => {
        answered([]);
        await serverReachabilityService.recordAnswers("server-1", ["q8Zt3vN1xR5bL0wK7mJ2cA"], NOW);
        expect(mocks.nodeUpdate).not.toHaveBeenCalled();
        await serverReachabilityService.recordAnswers("server-1", [], NOW);
        expect(mocks.probeFindMany).toHaveBeenCalledTimes(1);
    });
});

describe("PostgreSQL's clock", () => {
    it("judges and probes by the database's time, not the worker's", async () => {
        const database = new Date("2026-12-03T12:00:00Z");
        mocks.claim.mockResolvedValueOnce([{ now: database }]);
        mocks.nodeFindMany.mockResolvedValue([]);
        await serverReachabilityService.sweep();
        expect(mocks.nodeFindMany).toHaveBeenNthCalledWith(
            1,
            expect.objectContaining({
                where: expect.objectContaining({ reachabilityRoundAt: { lt: new Date(database.getTime() - 60_000) } }),
            }),
        );
    });

    it("records answers at the database's time", async () => {
        const database = new Date("2026-12-03T12:00:00Z");
        mocks.claim.mockResolvedValueOnce([{ now: database }]);
        mocks.probeFindMany.mockResolvedValue([{ address: "51.83.12.7" }]);
        await serverReachabilityService.recordAnswers("server-1", ["a"]);
        expect(mocks.probeUpdateMany).toHaveBeenCalledWith(expect.objectContaining({ data: { answeredAt: database } }));
    });
});

describe("judging rounds", () => {
    const round = new Date(NOW.getTime() - 61_000);
    const stale = (reachability: string | null, misses: number) =>
        mocks.nodeFindMany.mockResolvedValueOnce([
            {
                id: "server-1",
                computeId: "compute-1",
                reachability,
                reachabilityMisses: misses,
                reachabilityRoundAt: round,
                endpoints: { public: "51.83.12.7:51820", lan: [] },
            },
        ]);

    it("keeps a PUBLIC Server PUBLIC through two unanswered rounds", async () => {
        stale("PUBLIC", 0);
        mocks.nodeFindMany.mockResolvedValueOnce([]);
        await serverReachabilityService.sweep(NOW);
        expect(mocks.nodeUpdateMany).toHaveBeenCalledWith({
            where: { id: "server-1", reachabilityRoundAt: round },
            data: { reachabilityMisses: 1, reachabilityRoundAt: null },
        });
        expect(mocks.replan).not.toHaveBeenCalled();
    });

    it("makes a PUBLIC Server NAT at its third unanswered round in a row", async () => {
        stale("PUBLIC", 2);
        mocks.nodeFindMany.mockResolvedValueOnce([]);
        await serverReachabilityService.sweep(NOW);
        expect(mocks.nodeUpdateMany).toHaveBeenCalledWith({
            where: { id: "server-1", reachabilityRoundAt: round },
            data: {
                reachabilityMisses: 3,
                reachabilityRoundAt: null,
                reachability: "NAT",
                endpoints: { public: null, lan: [] },
            },
        });
        expect(mocks.replan).toHaveBeenCalledWith("compute-1", NOW);
    });

    it("makes a Server never classified NAT at its first miss, and judges a round once", async () => {
        stale(null, 0);
        mocks.nodeFindMany.mockResolvedValueOnce([]);
        mocks.nodeUpdateMany.mockResolvedValue({ count: 0 });
        await serverReachabilityService.sweep(NOW);
        // Another instance judged the round first: nothing more happens here.
        expect(mocks.replan).not.toHaveBeenCalled();
        stale(null, 0);
        mocks.nodeFindMany.mockResolvedValueOnce([]);
        mocks.nodeUpdateMany.mockResolvedValue({ count: 1 });
        await serverReachabilityService.sweep(NOW);
        expect(mocks.nodeUpdateMany).toHaveBeenLastCalledWith(
            expect.objectContaining({ data: expect.objectContaining({ reachability: "NAT", reachabilityMisses: 1 }) }),
        );
        expect(mocks.replan).toHaveBeenCalledWith("compute-1", NOW);
    });
});

describe("the outside probe of a lost Server", () => {
    beforeEach(() => {
        mocks.nodeFindUniqueOrThrow.mockResolvedValue({
            observedPublicIpv4: "51.83.12.7",
            agentSessions: [{ address: "51.83.12.8" }],
        });
    });

    it("answers when something at one of its own addresses does", async () => {
        mocks.neighbours.mockResolvedValue([]);
        expect(await serverReachabilityService.answersOutside("server-1")).toBe(true);
        expect(mocks.connects).toHaveLength(4);
    });

    it("asks nothing of an address a connected Server shares, which may be what answers", async () => {
        mocks.neighbours.mockResolvedValue([
            { address: "51.83.12.8", server: { observedPublicIpv4: null } },
            { address: null, server: { observedPublicIpv4: "51.83.12.7" } },
        ]);
        expect(await serverReachabilityService.answersOutside("server-1")).toBe(false);
        expect(mocks.connects).toEqual([]);
    });
});
