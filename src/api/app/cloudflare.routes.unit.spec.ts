const mocks = vi.hoisted(() => ({
    resolve: vi.fn(),
    setStrictSsl: vi.fn(),
    forApp: vi.fn(),
}));
vi.mock("@/api/resolvers", () => ({ resolve: mocks.resolve }));
vi.mock("@/api/authorize", () => ({ authorize: vi.fn(), requireOperator: vi.fn() }));
vi.mock("@/api/activity", () => ({ recordActivity: vi.fn() }));
vi.mock("@/server/domains/cloudflare-domain.service", () => ({ default: { setStrictSsl: mocks.setStrictSsl } }));
vi.mock("@/server/metrics/cloudflare-traffic.service", () => ({ default: { forApp: mocks.forApp } }));

import { ServiceException } from "@/shared/model/service.exception.model";
import { appRoutesUnderTest } from "./app-routes-test.utils";
import { cloudflareRoutes } from "./cloudflare.routes";

const call = appRoutesUnderTest(cloudflareRoutes);
const domain = { id: "d-1", name: "example.com", cloudflareZoneId: "z1", cloudflareConnectionId: "c1" };

beforeEach(() => {
    vi.clearAllMocks();
    mocks.resolve.mockResolvedValue({ rows: { row: domain }, subject: {} });
});

describe("Cloudflare on /api/app", () => {
    it("sets the zone of the Domain the path names to Full (strict), and answers Cloudflare's refusal", async () => {
        await expect(call("POST", "/domains/d-1/cloudflare-ssl", {})).resolves.toMatchObject({ status: 200 });
        expect(mocks.setStrictSsl).toHaveBeenCalledWith(domain);

        mocks.setStrictSsl.mockRejectedValueOnce(
            new ServiceException("Cloudflare request failed (HTTP 403, code 10000): Authentication error"),
        );
        const refused = await call("POST", "/domains/d-1/cloudflare-ssl", {});
        expect(refused.status).toBe(400);
        expect(refused.body).toMatchObject({
            detail: "Cloudflare request failed (HTTP 403, code 10000): Authentication error",
        });
    });

    it("answers an App's Cloudflare traffic for the range asked", async () => {
        mocks.forApp.mockResolvedValueOnce({ state: "reconnect", message: "Reconnect Cloudflare to allow it." });
        const traffic = await call("GET", "/apps/app-1/cloudflare-traffic?range=24h");
        expect(traffic.body).toEqual({ state: "reconnect", message: "Reconnect Cloudflare to allow it." });
        expect(mocks.forApp).toHaveBeenCalledWith("app-1", "24h");
        await expect(call("GET", "/apps/app-1/cloudflare-traffic?range=2y")).resolves.toMatchObject({ status: 422 });
    });
});
