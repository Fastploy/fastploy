const mocks = vi.hoisted(() => ({ getFromHeaders: vi.fn(), completeInstall: vi.fn() }));

vi.mock("@/server/auth/user-session.service", () => ({ default: { getFromHeaders: mocks.getFromHeaders } }));
vi.mock("@/server/connections/zeeli-vault-installation.service", () => ({
    default: { completeInstall: mocks.completeInstall },
}));
vi.mock("@/server/connections/zeeli-vault-link.service", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@/server/connections/zeeli-vault-link.service")>()),
    default: {},
}));
vi.mock("@/server/adapters/db.client", () => ({ default: { client: {} } }));
vi.mock("@/server/adapters/zeeli-vault.adapter", () => ({ default: {}, ZeeliVaultError: class {} }));

import { ZeeliVaultConnectError } from "@/server/connections/zeeli-vault-link.service";
import { zeeliVaultInstalled as GET } from "./zeeli-vault-installed";

const state = "s".repeat(43);
const admin = { userId: "user-1", organizationId: "org-1", organizationRole: "owner" };

async function callback(query = `state=${state}&installation=install_1`) {
    const response = await GET(
        new Request(`http://internal:3851/api/integrations/zeeli-vault/installed?${query}`, {
            headers: { cookie: "session" },
        }),
    );
    return response.headers.get("location");
}

describe("GET /api/integrations/zeeli-vault/installed", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.stubEnv("PUBLIC_URL", "https://app.fastploy.test");
        mocks.getFromHeaders.mockResolvedValue(admin);
        mocks.completeInstall.mockResolvedValue(undefined);
    });
    afterEach(() => vi.unstubAllEnvs());

    it("returns to Integrations once installed", async () => {
        expect(await callback()).toBe("https://app.fastploy.test/settings/integrations?zeeliVault=connected");
        expect(mocks.completeInstall).toHaveBeenCalledWith(admin, { state, vaultInstallationId: "install_1" });
    });

    it("sends signed-out people to sign in and back", async () => {
        mocks.getFromHeaders.mockResolvedValue(null);
        const location = new URL((await callback()) ?? "");
        expect(location.pathname).toBe("/auth");
        expect(location.searchParams.get("callbackURL")).toBe(
            `/api/integrations/zeeli-vault/installed?state=${state}&installation=install_1`,
        );
        expect(mocks.completeInstall).not.toHaveBeenCalled();
    });

    it("rejects malformed requests and people who may not install Zeeli Vault", async () => {
        for (const query of [
            "state=short&installation=install_1",
            `state=${state}&installation=../../x`,
            `state=${state}`,
        ]) {
            expect(await callback(query)).toBe("https://app.fastploy.test/settings/integrations?zeeliVault=invalid");
        }
        mocks.getFromHeaders.mockResolvedValue({ ...admin, organizationRole: "member" });
        expect(await callback()).toBe("https://app.fastploy.test/settings/integrations?zeeliVault=forbidden");
        expect(mocks.completeInstall).not.toHaveBeenCalled();
    });

    it("explains a failed installation, or an unknown error as failed", async () => {
        mocks.completeInstall.mockRejectedValueOnce(new ZeeliVaultConnectError("expired"));
        expect(await callback()).toBe("https://app.fastploy.test/settings/integrations?zeeliVault=expired");

        const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
        mocks.completeInstall.mockRejectedValueOnce(new Error("database down"));
        expect(await callback()).toBe("https://app.fastploy.test/settings/integrations?zeeliVault=failed");
        expect(error).toHaveBeenCalledWith("[ZeeliVault] Installation callback failed.", "database down");
        error.mockRestore();
    });
});
