const mocks = vi.hoisted(() => ({
    servers: vi.fn(),
    signal: vi.fn(),
    net: vi.fn(),
    proxy: vi.fn(),
}));
vi.mock("../adapters/db.client", () => ({ default: { client: { computeNode: { findMany: mocks.servers } } } }));
vi.mock("../compute/node-work-signal.utils", () => ({
    ENDPOINT_WORK: ["net.config", "proxy.config"],
    signalNodeWork: mocks.signal,
}));
vi.mock("./net-config.service", () => ({ default: { desiredFor: mocks.net } }));
vi.mock("./proxy-config.service", () => ({ default: { desiredFor: mocks.proxy } }));

import endpointsPort from "./endpoints.port";

type Row = {
    id: string;
    name: string;
    capabilities: string[];
    proxyAppliedRevision: string | null;
    netAppliedRevision: string | null;
};
const row = (id: string, applied: Partial<Row> = {}): Row => ({
    id,
    name: id,
    capabilities: ["proxy", "net"],
    proxyAppliedRevision: "proxy-old",
    netAppliedRevision: "net-old",
    ...applied,
});

/** The last read repeats. */
function serversRead(...reads: Row[][]) {
    let index = 0;
    mocks.servers.mockImplementation(async () => {
        const read = reads[Math.min(index, reads.length - 1)] ?? [];
        index++;
        return read.map((server) => ({ computeId: "compute-1", sealingPublicKey: "age1x", ...server }));
    });
}

describe("EndpointsPort", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        endpointsPort.boundMs = 10_000;
        mocks.net.mockResolvedValue({ revision: "net-new" });
        mocks.proxy.mockImplementation(async (server: { id: string }) => ({ revision: `proxy-new-${server.id}` }));
    });

    it("wakes the Compute's active entrances and answers once each applied both new documents", async () => {
        serversRead(
            [row("a"), row("b")],
            [row("a", { proxyAppliedRevision: "proxy-new-a", netAppliedRevision: "net-new" }), row("b")],
            [row("b", { proxyAppliedRevision: "proxy-new-b", netAppliedRevision: "net-new" })],
        );
        await expect(endpointsPort.changed("compute-1")).resolves.toEqual([]);
        expect(mocks.signal.mock.calls).toEqual([
            ["a", ["net.config", "proxy.config"]],
            ["b", ["net.config", "proxy.config"]],
        ]);
        expect(mocks.servers).toHaveBeenNthCalledWith(
            1,
            expect.objectContaining({
                where: { computeId: "compute-1", status: "ACTIVE", lostAt: null },
            }),
        );
        expect(mocks.servers).toHaveBeenLastCalledWith(
            expect.objectContaining({
                where: { id: { in: ["b"] }, status: "ACTIVE", lostAt: null },
            }),
        );
    });

    it("waits for the network document too, after the proxy took the change", async () => {
        serversRead(
            [row("a", { proxyAppliedRevision: "proxy-new-a" })],
            [row("a", { proxyAppliedRevision: "proxy-new-a", netAppliedRevision: "net-new" })],
        );
        await expect(endpointsPort.changed("compute-1")).resolves.toEqual([]);
        expect(mocks.servers).toHaveBeenCalledTimes(2);
    });

    it("counts a revision desired since the change even when a later change replaced it", async () => {
        mocks.proxy.mockResolvedValueOnce({ revision: "proxy-1" }).mockResolvedValue({ revision: "proxy-2" });
        serversRead(
            [row("a", { netAppliedRevision: "net-new" })],
            [row("a", { proxyAppliedRevision: "proxy-1", netAppliedRevision: "net-new" })],
        );
        await expect(endpointsPort.changed("compute-1")).resolves.toEqual([]);
    });

    it("makes the documents once, however often it reads what the entrances applied", async () => {
        const waiting = [row("a"), row("b")];
        const applied = { proxyAppliedRevision: "proxy-new-a", netAppliedRevision: "net-new" };
        serversRead(
            waiting,
            waiting,
            [row("a", applied), row("b")],
            [row("b")],
            [row("b")],
            [row("b", { proxyAppliedRevision: "proxy-new-b", netAppliedRevision: "net-new" })],
        );
        await expect(endpointsPort.changed("compute-1")).resolves.toEqual([]);
        expect(mocks.servers).toHaveBeenCalledTimes(6);
        expect(mocks.net).toHaveBeenCalledOnce();
        expect(mocks.proxy).toHaveBeenCalledTimes(2);
    });

    it("recognises a document that changed during the wait, once an entrance applies it", async () => {
        mocks.net.mockResolvedValueOnce({ revision: "net-1" }).mockResolvedValue({ revision: "net-2" });
        const proxy = { proxyAppliedRevision: "proxy-new-a" };
        serversRead([row("a", proxy)], [row("a", proxy)], [row("a", { ...proxy, netAppliedRevision: "net-2" })]);
        await expect(endpointsPort.changed("compute-1")).resolves.toEqual([]);
        expect(mocks.servers).toHaveBeenCalledTimes(3);
        expect(mocks.net).toHaveBeenCalledTimes(2);
    });

    it("recognises a document that went back to what the entrance runs, which it never applies again", async () => {
        mocks.net.mockResolvedValueOnce({ revision: "net-new" }).mockResolvedValue({ revision: "net-old" });
        serversRead([row("a", { proxyAppliedRevision: "proxy-new-a" })]);
        await expect(endpointsPort.changed("compute-1")).resolves.toEqual([]);
        expect(mocks.net).toHaveBeenCalledTimes(2);
    });

    it("answers the entrances that did not apply within the bound", async () => {
        endpointsPort.boundMs = 0;
        serversRead([row("b"), row("a", { proxyAppliedRevision: "proxy-new-a", netAppliedRevision: "net-new" })]);
        await expect(endpointsPort.changed("compute-1")).resolves.toEqual(["b"]);
    });

    it("skips a Server out of DNS and one that takes neither document", async () => {
        serversRead(
            [
                row("workloads-only", { capabilities: ["workloads"] }),
                row("net-only", { capabilities: ["net"], netAppliedRevision: "net-new" }),
                row("leaving", { capabilities: ["net"] }),
            ],
            [],
        );
        await expect(endpointsPort.changed("compute-1")).resolves.toEqual([]);
        expect(mocks.signal.mock.calls).toEqual([
            ["net-only", ["net.config", "proxy.config"]],
            ["leaving", ["net.config", "proxy.config"]],
        ]);
    });

    it("leaves the network document out for a Compute whose entrances do not take it", async () => {
        serversRead([row("a", { capabilities: ["proxy"], proxyAppliedRevision: "proxy-new-a" })]);
        await expect(endpointsPort.changed("compute-1")).resolves.toEqual([]);
        expect(mocks.net).not.toHaveBeenCalled();
    });
});
