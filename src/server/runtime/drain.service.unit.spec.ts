vi.mock("../adapters/db.client", () => ({ default: { client: {} } }));

import { leavingOf } from "./drain.service";

const NOW = new Date("2026-12-07T12:00:00Z");
const server = (id: string, overrides: Partial<Parameters<typeof leavingOf>[0][number]> = {}) => ({
    id,
    roles: ["general", "ingress"],
    status: "ACTIVE",
    entranceAddress: null,
    entranceLeftAt: null,
    drainingSince: null,
    ...overrides,
});

describe("leavingOf", () => {
    it("names every Server without the Apps role, being removed or drained for a restart, for all Replicas", () => {
        const leaving = leavingOf(
            [
                server("apps"),
                server("builds", { roles: ["build", "ingress"] }),
                server("edge", { roles: ["ingress"] }),
                server("removed", { status: "DECOMMISSIONING" }),
                server("restarting", { drainingSince: NOW }),
            ],
            NOW,
        );
        expect([...leaving.all].sort()).toEqual(["builds", "edge", "removed", "restarting"]);
        expect([...leaving.entrance]).toEqual([]);
    });

    it("names a Server without Web traffic for Replicas keeping the client's address, once resolvers forgot it", () => {
        const leaving = leavingOf(
            [
                server("never-listed", { roles: ["general"] }),
                server("still-listed", { roles: ["general"], entranceAddress: "203.0.113.7" }),
                server("just-left", { roles: ["general"], entranceLeftAt: new Date(NOW.getTime() - 30_000) }),
                server("forgotten", { roles: ["general"], entranceLeftAt: new Date(NOW.getTime() - 120_000) }),
            ],
            NOW,
        );
        expect([...leaving.entrance].sort()).toEqual(["forgotten", "never-listed"]);
        expect([...leaving.all]).toEqual([]);
    });
});
