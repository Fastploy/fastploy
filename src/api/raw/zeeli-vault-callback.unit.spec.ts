const mocks = vi.hoisted(() => ({ getFromHeaders: vi.fn(), completeConnect: vi.fn() }));

vi.mock("@/server/auth/user-session.service", () => ({ default: { getFromHeaders: mocks.getFromHeaders } }));
vi.mock("@/server/connections/zeeli-vault-link.service", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@/server/connections/zeeli-vault-link.service")>()),
    default: { completeConnect: mocks.completeConnect },
}));
vi.mock("@/server/adapters/db.client", () => ({ default: { client: {} } }));
vi.mock("@/server/adapters/zeeli-vault.adapter", () => ({ default: {}, ZeeliVaultError: class {} }));

import { ZeeliVaultConnectError } from "@/server/connections/zeeli-vault-link.service";
import { zeeliVaultCallback as GET } from "./zeeli-vault-callback";

const state = "s".repeat(43);
const admin = { userId: "user-1", organizationId: "org-1", organizationRole: "owner" };
const target = { projectId: "project-1", environmentId: "env-1" };

async function callback(query = `state=${state}&link=link_1`) {
    const response = await GET(
        new Request(`http://internal:3851/api/integrations/zeeli-vault/callback?${query}`, {
            headers: { cookie: "session" },
        }),
    );
    return response.headers.get("location");
}

describe("GET /api/integrations/zeeli-vault/callback", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.stubEnv("PUBLIC_URL", "https://app.fastploy.test");
        mocks.getFromHeaders.mockResolvedValue(admin);
        mocks.completeConnect.mockResolvedValue(target);
    });
    afterEach(() => vi.unstubAllEnvs());

    it("returns to the Environment's settings once connected", async () => {
        expect(await callback()).toBe("https://app.fastploy.test/project-1/env-1?zeeliVault=connected");
        expect(mocks.completeConnect).toHaveBeenCalledWith(admin, { state, vaultLinkId: "link_1" });
    });

    it("sends signed-out people to sign in and back", async () => {
        mocks.getFromHeaders.mockResolvedValue(null);
        const location = new URL((await callback()) ?? "");
        expect(location.pathname).toBe("/auth");
        expect(location.searchParams.get("callbackURL")).toBe(
            `/api/integrations/zeeli-vault/callback?state=${state}&link=link_1`,
        );
        expect(mocks.completeConnect).not.toHaveBeenCalled();
    });

    it("rejects malformed requests and people who may not change Environments", async () => {
        for (const query of ["state=short&link=link_1", `state=${state}&link=../../x`, `state=${state}`]) {
            expect(await callback(query)).toBe("https://app.fastploy.test/projects?zeeliVault=invalid");
        }
        mocks.getFromHeaders.mockResolvedValue({ ...admin, organizationRole: "member" });
        expect(await callback()).toBe("https://app.fastploy.test/projects?zeeliVault=forbidden");
        expect(mocks.completeConnect).not.toHaveBeenCalled();
    });

    it("explains a failed connection where it started, or in Projects when no Environment is known", async () => {
        mocks.completeConnect.mockRejectedValueOnce(new ZeeliVaultConnectError("expired", target));
        expect(await callback()).toBe("https://app.fastploy.test/project-1/env-1?zeeliVault=expired");
        mocks.completeConnect.mockRejectedValueOnce(new ZeeliVaultConnectError("invalid"));
        expect(await callback()).toBe("https://app.fastploy.test/projects?zeeliVault=invalid");
        const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
        mocks.completeConnect.mockRejectedValueOnce(new Error("database down"));
        expect(await callback()).toBe("https://app.fastploy.test/projects?zeeliVault=failed");
        expect(error).toHaveBeenCalledWith("[ZeeliVault] Connection callback failed.", "database down");
        error.mockRestore();
    });
});
