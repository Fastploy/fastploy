const mocks = vi.hoisted(() => ({ limit: vi.fn(), start: vi.fn(), poll: vi.fn() }));
vi.mock("@/server/utils/registration-rate-limit.utils", () => ({ assertRegistrationRateLimit: mocks.limit }));
vi.mock("@/server/auth/cli-device-authorization.service", () => ({
    default: { start: mocks.start, poll: mocks.poll },
    POLL_INTERVAL_SECONDS: 5,
}));

import { pollCliLogin as poll, startCliLogin as start } from "./cli-device";

const request = (body: unknown) =>
    new Request("http://localhost/api/cli/device", { method: "POST", body: JSON.stringify(body) });

describe("CLI device routes", () => {
    beforeEach(() => vi.resetAllMocks());

    it("slows down clients over the rate limit", async () => {
        mocks.limit.mockImplementation(() => {
            throw new Error("Too many attempts.");
        });
        const started = await start(request({}));
        expect(started.status).toBe(429);
        expect(await started.json()).toMatchObject({ error: "slow_down" });
        expect(await (await poll(request({ device_code: "x" }))).json()).toEqual({ error: "slow_down" });
        expect(mocks.start).not.toHaveBeenCalled();
        expect(mocks.poll).not.toHaveBeenCalled();
    });

    it("reads no more than a device's name or code takes", async () => {
        mocks.start.mockResolvedValue({ deviceCode: "d", userCode: "BCDF-GHJK", expiresIn: 600 });
        const padding = "x".repeat(16 * 1024);
        await start(request({ deviceName: "laptop" }));
        await start(request({ deviceName: "laptop", padding }));
        expect(mocks.start.mock.calls).toEqual([["laptop"], [""]]);
        expect((await poll(request({ device_code: "d", padding }))).status).toBe(400);
        expect(mocks.poll).not.toHaveBeenCalled();
    });

    it("names the device only when the body says so", async () => {
        mocks.start.mockResolvedValue({ deviceCode: "d", userCode: "BCDF-GHJK", expiresIn: 600 });
        await start(new Request("http://localhost/api/cli/device/code", { method: "POST", body: "not json" }));
        await start(request({ deviceName: 42 }));
        expect(mocks.start).toHaveBeenNthCalledWith(1, "");
        expect(mocks.start).toHaveBeenNthCalledWith(2, "");
    });
});
