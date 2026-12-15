const mocks = vi.hoisted(() => ({ getFromHeaders: vi.fn(), completeConnect: vi.fn(), adoptAll: vi.fn() }));

vi.mock("@/server/auth/user-session.service", () => ({ default: { getFromHeaders: mocks.getFromHeaders } }));
vi.mock("@/server/connections/cloudflare-connection.service", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@/server/connections/cloudflare-connection.service")>()),
    default: { completeConnect: mocks.completeConnect },
}));
vi.mock("@/server/domains/cloudflare-domain.service", () => ({ default: { adoptAll: mocks.adoptAll } }));
vi.mock("@/server/adapters/db.client", () => ({ default: { client: {} } }));

import { CloudflareConnectError } from "@/server/connections/cloudflare-connection.service";
import { cloudflareCallback as GET } from "./cloudflare-callback";

const state = "s".repeat(43);
const admin = { userId: "user-1", organizationId: "org-1", organizationRole: "owner" };

async function callback(query = `state=${state}&code=code-1`) {
    const response = await GET(
        new Request(`http://internal:3851/api/integrations/cloudflare/callback?${query}`, {
            headers: { cookie: "session" },
        }),
    );
    return response.headers.get("location");
}

describe("GET /api/integrations/cloudflare/callback", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.stubEnv("PUBLIC_URL", "https://app.fastploy.test");
        mocks.getFromHeaders.mockResolvedValue(admin);
        mocks.completeConnect.mockResolvedValue({ returnPath: null });
        mocks.adoptAll.mockResolvedValue(undefined);
    });
    afterEach(() => vi.unstubAllEnvs());

    it("connects, adopts the domains Cloudflare now reaches, and returns to Integrations", async () => {
        expect(await callback()).toBe("https://app.fastploy.test/settings/integrations?cloudflare=connected");
        expect(mocks.completeConnect).toHaveBeenCalledWith(admin, { state, code: "code-1" });
        expect(mocks.adoptAll).toHaveBeenCalledWith("org-1");
    });

    it("returns to the page the connect started from, such as an App's Add custom domain", async () => {
        mocks.completeConnect.mockResolvedValue({ returnPath: "/project/p/app/a?tabName=settings" });
        expect(await callback()).toBe("https://app.fastploy.test/project/p/app/a?tabName=settings");
        expect(mocks.adoptAll).toHaveBeenCalledWith("org-1");
    });

    it("sends signed-out people to sign in and back", async () => {
        mocks.getFromHeaders.mockResolvedValue(null);
        const location = new URL((await callback()) ?? "");
        expect(location.pathname).toBe("/auth");
        expect(location.searchParams.get("callbackURL")).toBe(
            `/api/integrations/cloudflare/callback?state=${state}&code=code-1`,
        );
    });

    it("reports a declined consent, malformed requests and members who may not connect", async () => {
        expect(await callback(`state=${state}&error=access_denied`)).toBe(
            "https://app.fastploy.test/settings/integrations?cloudflare=denied",
        );
        vi.spyOn(console, "error").mockImplementation(() => undefined);
        expect(await callback(`state=${state}&error=unauthorized_client`)).toBe(
            "https://app.fastploy.test/settings/integrations?cloudflare=failed",
        );
        for (const query of [`state=short&code=c`, `state=${state}`]) {
            expect(await callback(query)).toBe("https://app.fastploy.test/settings/integrations?cloudflare=invalid");
        }
        mocks.getFromHeaders.mockResolvedValue({ ...admin, organizationRole: "member" });
        expect(await callback()).toBe("https://app.fastploy.test/settings/integrations?cloudflare=forbidden");
        expect(mocks.completeConnect).not.toHaveBeenCalled();
    });

    it("passes on how a connection ended, and hides unexpected failures", async () => {
        mocks.completeConnect.mockRejectedValueOnce(new CloudflareConnectError("expired"));
        expect(await callback()).toBe("https://app.fastploy.test/settings/integrations?cloudflare=expired");
        vi.spyOn(console, "error").mockImplementation(() => undefined);
        mocks.completeConnect.mockRejectedValueOnce(new Error("database down"));
        expect(await callback()).toBe("https://app.fastploy.test/settings/integrations?cloudflare=failed");
        expect(mocks.adoptAll).not.toHaveBeenCalled();
    });
});
