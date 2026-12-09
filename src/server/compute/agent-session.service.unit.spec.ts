const mocks = vi.hoisted(() => ({
    queryRaw: vi.fn(),
    findSessions: vi.fn(),
}));

vi.mock("../adapters/db.client", () => ({
    default: { client: { $queryRaw: mocks.queryRaw, agentSession: { findMany: mocks.findSessions } } },
}));

import agentSessionService from "./agent-session.service";

describe("closeCompute", () => {
    it("closes the sessions of a Compute's Servers a few Servers at a time", async () => {
        const now = new Date("2026-11-28T12:00:00Z");
        mocks.queryRaw.mockResolvedValue([{ now }]);
        const servers = Array.from({ length: 12 }, (_, index) => ({ serverId: `server-${index}` }));
        mocks.findSessions.mockResolvedValue(servers);
        let running = 0;
        let most = 0;
        const closeServer = vi.spyOn(agentSessionService, "closeServer").mockImplementation(async () => {
            running++;
            most = Math.max(most, running);
            await new Promise((resolve) => setTimeout(resolve, 5));
            running--;
        });
        onTestFinished(() => closeServer.mockRestore());

        await agentSessionService.closeCompute("compute-id");

        expect(mocks.findSessions).toHaveBeenCalledWith(
            expect.objectContaining({ where: expect.objectContaining({ server: { computeId: "compute-id" } }) }),
        );
        expect(closeServer.mock.calls).toEqual(servers.map(({ serverId }) => [serverId, "removed", now]));
        expect(most).toBe(4);
    });
});
