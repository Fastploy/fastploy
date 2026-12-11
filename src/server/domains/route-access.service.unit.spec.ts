const mocks = vi.hoisted(() => ({ findApp: vi.fn(), inOrganization: vi.fn() }));
vi.mock("../adapters/db.client", () => ({ default: { client: { app: { findFirst: mocks.findApp } } } }));
vi.mock("../auth/user-session.service", () => ({ default: { inOrganization: mocks.inOrganization } }));

import type { UserSession } from "@/shared/model/sim-session.model";
import routeAccessService from "./route-access.service";
import { verifyForwardedRequest } from "./route-access.utils";

const session = { userId: "user-1", email: "dev@shop.test", organizationId: "org-1" } as UserSession;
const admin = { ...session, organizationRole: "admin" } as UserSession;
const app = { id: "app-web", name: "web", project: { organizationId: "org-2" } };
const signIn = (returnTo = "https://staging.shop.test/orders?page=2") =>
    routeAccessService.signIn(session, "app-web", returnTo);

beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("BETTER_AUTH_SECRET", "route-access-test-secret");
    vi.stubEnv("PUBLIC_URL", "https://app.fastploy.test");
    mocks.findApp.mockResolvedValue(app);
    mocks.inOrganization.mockResolvedValue(admin);
});
afterEach(() => vi.unstubAllEnvs());

describe("routeAccessService.signIn", () => {
    it("sends a member who can see the App back with a hand-off its hostname accepts", async () => {
        const destination = new URL(await signIn());
        expect(destination.origin + destination.pathname).toBe("https://staging.shop.test/orders");
        expect(destination.searchParams.get("page")).toBe("2");
        expect(mocks.findApp).toHaveBeenCalledWith({
            where: {
                id: "app-web",
                protection: "TEAM",
                domains: { some: { hostname: "staging.shop.test", unverifiedIn: "" } },
            },
            select: { id: true, name: true, project: { select: { organizationId: true } } },
        });
        // The App's Organization decides, even when another one is active.
        expect(mocks.inOrganization).toHaveBeenCalledWith(session, "org-2");
        const verdict = verifyForwardedRequest({
            app: "app-web",
            host: "staging.shop.test",
            uri: `${destination.pathname}${destination.search}`,
        });
        expect(verdict).toMatchObject({ status: 302, location: "https://staging.shop.test/orders?page=2" });
    });

    it("never sends anyone to an address that is not one of the App's team-protected hostnames", async () => {
        await expect(signIn("http://staging.shop.test/")).rejects.toThrow("This link is not a protected domain.");
        await expect(signIn("javascript:alert(1)")).rejects.toThrow("This link is not a protected domain.");
        await expect(signIn("/orders")).rejects.toThrow("This link is not a protected domain.");
        mocks.findApp.mockResolvedValue(null);
        await expect(signIn("https://evil.test/")).rejects.toThrow("This domain does not use team login.");
        expect(mocks.findApp).toHaveBeenLastCalledWith(
            expect.objectContaining({
                where: expect.objectContaining({ domains: { some: { hostname: "evil.test", unverifiedIn: "" } } }),
            }),
        );
    });

    it("turns away people outside the App's Organization, and members whose group cannot see the App", async () => {
        mocks.inOrganization.mockResolvedValue(null);
        await expect(signIn()).rejects.toThrow("Only people who can see web in Fastploy can open it.");
        mocks.inOrganization.mockResolvedValue({ ...session, userGroup: { name: "dev", roleProjectPermissions: [] } });
        await expect(signIn()).rejects.toThrow("Only people who can see web in Fastploy can open it.");
    });
});
