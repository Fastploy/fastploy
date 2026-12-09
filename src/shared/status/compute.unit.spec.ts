import { computeFleetStatus } from "./compute";

describe("computeFleetStatus", () => {
    it("counts Compute by the words on their status badges", () => {
        expect(
            computeFleetStatus([
                { status: "READY", count: 2 },
                { status: "UNREACHABLE", count: 1 },
                { status: "CONNECTING", count: 1 },
            ]),
        ).toEqual({ total: 4, connected: 2, attention: 1, attentionLine: "1 of 4 Compute needs attention" });
    });

    it("names no attention line while every Compute is connected or still in setup", () => {
        expect(computeFleetStatus([{ status: "READY", count: 1 }]).attentionLine).toBeUndefined();
        expect(computeFleetStatus([{ status: "connecting", count: 2 }])).toMatchObject({ connected: 0, attention: 0 });
        expect(computeFleetStatus([])).toEqual({ total: 0, connected: 0, attention: 0 });
    });

    it("says need for more than one", () => {
        expect(computeFleetStatus([{ status: "UNREACHABLE", count: 2 }]).attentionLine).toBe(
            "2 of 2 Compute need attention",
        );
    });
});
