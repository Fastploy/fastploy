const problems = vi.hoisted(() => vi.fn());
vi.mock("@/server/platform/control-plane-health.service", () => ({ default: { problems } }));

import { health as GET } from "./health";

describe("GET /api/health", () => {
    it("answers ok while the control plane is healthy", async () => {
        problems.mockResolvedValueOnce([]);

        const response = await GET();

        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ status: "ok" });
    });

    it("answers 503 with the failing checks", async () => {
        problems.mockResolvedValueOnce(["watches", "heartbeat"]);

        const response = await GET();

        expect(response.status).toBe(503);
        expect(await response.json()).toEqual({ status: "unavailable", problems: ["watches", "heartbeat"] });
    });
});
