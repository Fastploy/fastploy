const mocks = vi.hoisted(() => ({ findMany: vi.fn(), updateMany: vi.fn(), publish: vi.fn() }));

vi.mock("../adapters/db.client", () => ({
    default: { client: { compute: { findMany: mocks.findMany, updateMany: mocks.updateMany } } },
}));
vi.mock("../utils/live-changes.utils", () => ({ liveChanges: { publish: mocks.publish } }));

import computeStatusService from "./compute-status.service";

const now = new Date("2026-12-07T12:00:00Z");
const server = (sessionOpen: boolean, heartbeatAt: Date | null = null) => ({
    agentSessions: sessionOpen ? [{ id: "session" }] : [],
    eventCursor: heartbeatAt ? { heartbeatAt } : null,
});

describe("computeStatusService.refresh", () => {
    beforeEach(() => vi.clearAllMocks());

    it("turns a Compute without a connected Server unreachable and one with a connected Server ready", async () => {
        mocks.findMany.mockResolvedValue([
            { id: "away", status: "READY", nodes: [server(false), server(false, new Date(now.getTime() - 60_000))] },
            { id: "back", status: "UNREACHABLE", nodes: [server(false), server(false, now)] },
            { id: "same", status: "READY", nodes: [server(true)] },
        ]);
        mocks.updateMany.mockResolvedValue({ count: 1 });

        await computeStatusService.refresh(undefined, now);

        expect(mocks.findMany).toHaveBeenCalledWith(
            expect.objectContaining({ where: { generation: 2, status: { in: ["READY", "UNREACHABLE"] } } }),
        );
        expect(mocks.updateMany.mock.calls).toEqual([
            [{ where: { id: "away", status: "READY" }, data: { status: "UNREACHABLE" } }],
            [{ where: { id: "back", status: "UNREACHABLE" }, data: { status: "READY" } }],
        ]);
        expect(mocks.publish.mock.calls).toEqual([
            [{ topic: "compute", id: "away" }],
            [{ topic: "compute", id: "back" }],
        ]);
    });

    it("reads one Compute when asked, and tells no page when its status changed meanwhile", async () => {
        mocks.findMany.mockResolvedValue([{ id: "c1", status: "READY", nodes: [server(false)] }]);
        mocks.updateMany.mockResolvedValue({ count: 0 });

        await computeStatusService.refresh("c1", now);

        expect(mocks.findMany).toHaveBeenCalledWith(
            expect.objectContaining({ where: expect.objectContaining({ id: "c1" }) }),
        );
        expect(mocks.publish).not.toHaveBeenCalled();
    });
});
