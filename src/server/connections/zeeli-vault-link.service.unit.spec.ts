import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";

const mocks = vi.hoisted(() => ({
    environmentFindFirst: vi.fn(),
    userFindUnique: vi.fn(),
    requestDeleteMany: vi.fn(),
    requestCreate: vi.fn(),
    requestFindUnique: vi.fn(),
    requestUpdateMany: vi.fn(),
    linkFindFirst: vi.fn(),
    linkFindUnique: vi.fn(),
    linkCreate: vi.fn(),
    linkDeleteMany: vi.fn(),
    linkUpdateMany: vi.fn(),
    connectUrl: vi.fn(),
    exchange: vi.fn(),
    state: vi.fn(),
    values: vi.fn(),
    deleteLink: vi.fn(),
    appUpdateMany: vi.fn(),
    deploymentFindUnique: vi.fn(),
    deploymentUpdateMany: vi.fn(),
}));

vi.mock("@/server/adapters/db.client", () => {
    const tx = {
        zeeliVaultLinkRequest: { updateMany: mocks.requestUpdateMany },
        zeeliVaultLink: { create: mocks.linkCreate },
    };
    return {
        default: {
            client: {
                environment: { findFirst: mocks.environmentFindFirst },
                user: { findUnique: mocks.userFindUnique },
                zeeliVaultLinkRequest: {
                    deleteMany: mocks.requestDeleteMany,
                    create: mocks.requestCreate,
                    findUnique: mocks.requestFindUnique,
                },
                zeeliVaultLink: {
                    findFirst: mocks.linkFindFirst,
                    findUnique: mocks.linkFindUnique,
                    create: mocks.linkCreate,
                    deleteMany: mocks.linkDeleteMany,
                    updateMany: mocks.linkUpdateMany,
                },
                app: { updateMany: mocks.appUpdateMany },
                appDeployment: { findUnique: mocks.deploymentFindUnique, updateMany: mocks.deploymentUpdateMany },
                $transaction: (work: ((client: typeof tx) => Promise<unknown>) | Promise<unknown>[]) =>
                    Array.isArray(work) ? Promise.all(work) : work(tx),
            },
        },
    };
});
vi.mock("@/server/adapters/zeeli-vault.adapter", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@/server/adapters/zeeli-vault.adapter")>()),
    default: {
        connectUrl: mocks.connectUrl,
        exchange: mocks.exchange,
        state: mocks.state,
        values: mocks.values,
        deleteLink: mocks.deleteLink,
    },
}));
vi.mock("@/server/platform/token-issuer.service", () => ({ default: {} }));

import { createTestApp } from "@/__tests__/app-test.utils";
import { ZeeliVaultError } from "@/server/adapters/zeeli-vault.adapter";
import { zeeliVaultValuesDigest } from "@/server/connections/zeeli-vault.utils";
import zeeliVaultLinkService, { ZeeliVaultConnectError } from "@/server/connections/zeeli-vault-link.service";
import { DeploymentFailedException } from "@/shared/model/service.exception.model";
import type { UserSession } from "@/shared/model/sim-session.model";

const session = { userId: "user-1", email: "ada@example.com", organizationId: "org-1" } as UserSession;
const target = { projectId: "project-1", environmentId: "env-1" };
const scope = { ...target, organizationId: "org-1", vaultLinkId: "link-1" };
const exchange = {
    token: "zv_token",
    expiresAt: "2026-09-23T12:10:00Z",
    organization: { id: "vorg", name: "Acme" },
    project: { id: "vproj", name: "api" },
    environment: { id: "venv", name: "production" },
};
const digest = (value: string) => createHash("sha256").update(value).digest("hex");

function linkRequest(overrides: Record<string, unknown> = {}) {
    return {
        id: "request-1",
        userId: "user-1",
        environmentId: "env-1",
        consumedAt: null,
        expiresAt: new Date(Date.now() + 60_000),
        environment: { projectId: "project-1", organizationId: "org-1" },
        ...overrides,
    };
}

async function connectFailure(input = { state: "state", vaultLinkId: "link-1" }) {
    const error = await zeeliVaultLinkService.completeConnect(session, input).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ZeeliVaultConnectError);
    return error as ZeeliVaultConnectError;
}

beforeEach(() => {
    vi.clearAllMocks();
    mocks.requestFindUnique.mockResolvedValue(linkRequest());
    mocks.requestUpdateMany.mockResolvedValue({ count: 1 });
    mocks.exchange.mockResolvedValue(exchange);
    mocks.state.mockResolvedValue({ version: 7, updatedAt: "2026-09-23T12:00:00Z", keys: ["A"] });
});

describe("ZeeliVaultLinkService.startConnect", () => {
    beforeEach(() => {
        mocks.environmentFindFirst.mockResolvedValue({
            id: "env-1",
            name: "Production",
            projectId: "project-1",
            project: { name: "Shop" },
            organization: { name: "Acme" },
            zeeliVaultLink: null,
        });
        mocks.userFindUnique.mockResolvedValue({ name: "Ada Lovelace" });
        mocks.connectUrl.mockResolvedValue("https://vault.test/connect/fastploy?request=jwt");
    });

    it("stores only the state's hash, bound to the user and Environment for ten minutes", async () => {
        const before = Date.now();
        expect(await zeeliVaultLinkService.startConnect(session, "env-1")).toBe(
            "https://vault.test/connect/fastploy?request=jwt",
        );
        expect(mocks.environmentFindFirst.mock.calls[0][0].where).toEqual({ id: "env-1", organizationId: "org-1" });
        const [{ state, ...names }] = mocks.connectUrl.mock.calls[0];
        expect(names).toEqual({
            organizationId: "org-1",
            projectId: "project-1",
            environmentId: "env-1",
            organizationName: "Acme",
            projectName: "Shop",
            environmentName: "Production",
            requestedBy: "Ada Lovelace",
        });
        expect(Buffer.from(state, "base64url")).toHaveLength(32);
        const { data } = mocks.requestCreate.mock.calls[0][0];
        expect(data).toMatchObject({ stateDigest: digest(state), environmentId: "env-1", userId: "user-1" });
        expect(JSON.stringify(data)).not.toContain(state);
        expect(data.expiresAt.getTime() - before).toBeGreaterThanOrEqual(10 * 60_000);
        expect(data.expiresAt.getTime() - Date.now()).toBeLessThanOrEqual(10 * 60_000);
        expect(mocks.requestDeleteMany).toHaveBeenCalledWith({ where: { expiresAt: { lt: expect.any(Date) } } });
    });

    it("names the requester by email without a display name", async () => {
        mocks.userFindUnique.mockResolvedValue({ name: "" });
        await zeeliVaultLinkService.startConnect(session, "env-1");
        expect(mocks.connectUrl.mock.calls[0][0].requestedBy).toBe("ada@example.com");
    });

    it("refuses Environments of other Organizations and ones already connected", async () => {
        mocks.environmentFindFirst.mockResolvedValueOnce(null);
        await expect(zeeliVaultLinkService.startConnect(session, "env-1")).rejects.toThrow("Environment not found.");
        mocks.environmentFindFirst.mockResolvedValueOnce({ zeeliVaultLink: { environmentId: "env-1" } });
        await expect(zeeliVaultLinkService.startConnect(session, "env-1")).rejects.toThrow("already connected");
        expect(mocks.requestCreate).not.toHaveBeenCalled();
    });
});

describe("ZeeliVaultLinkService.completeConnect", () => {
    it("verifies the link at Vault and stores Vault's names, never the browser's", async () => {
        expect(await zeeliVaultLinkService.completeConnect(session, { state: "state", vaultLinkId: "link-1" })).toEqual(
            target,
        );
        expect(mocks.requestFindUnique.mock.calls[0][0].where).toEqual({ stateDigest: digest("state") });
        expect(mocks.exchange).toHaveBeenCalledWith(scope);
        expect(mocks.state).toHaveBeenCalledWith(scope);
        expect(mocks.requestUpdateMany.mock.calls[0][0].where).toMatchObject({ id: "request-1", consumedAt: null });
        expect(mocks.linkCreate.mock.calls[0][0].data).toEqual({
            environmentId: "env-1",
            vaultLinkId: "link-1",
            vaultOrganizationId: "vorg",
            vaultOrganizationName: "Acme",
            vaultProjectId: "vproj",
            vaultProjectName: "api",
            vaultEnvironmentId: "venv",
            vaultEnvironmentName: "production",
            latestVersion: 7,
            lastCheckedAt: expect.any(Date),
            createdByUserId: "user-1",
        });
    });

    it("rejects an unknown state or one of another user or Organization without naming its Environment", async () => {
        mocks.requestFindUnique.mockResolvedValueOnce(null);
        expect(await connectFailure()).toMatchObject({ outcome: "invalid", target: undefined });
        mocks.requestFindUnique.mockResolvedValueOnce(linkRequest({ userId: "someone-else" }));
        expect(await connectFailure()).toMatchObject({ outcome: "invalid", target: undefined });
        mocks.requestFindUnique.mockResolvedValueOnce(
            linkRequest({ environment: { projectId: "project-1", organizationId: "org-2" } }),
        );
        expect(await connectFailure()).toMatchObject({ outcome: "invalid", target: undefined });
        expect(mocks.exchange).not.toHaveBeenCalled();
    });

    it("rejects a used or expired request before asking Vault", async () => {
        mocks.requestFindUnique.mockResolvedValueOnce(linkRequest({ consumedAt: new Date() }));
        expect(await connectFailure()).toMatchObject({ outcome: "used", target });
        mocks.requestFindUnique.mockResolvedValueOnce(linkRequest({ expiresAt: new Date(Date.now() - 1) }));
        expect(await connectFailure()).toMatchObject({ outcome: "expired", target });
        expect(mocks.exchange).not.toHaveBeenCalled();
        expect(mocks.linkCreate).not.toHaveBeenCalled();
    });

    it("stores nothing when Vault refuses the link, such as one made for another Environment", async () => {
        for (const [error, outcome] of [
            [new ZeeliVaultError("invalid_token", "no"), "invalid_token"],
            [new ZeeliVaultError("link_not_found", "no"), "link_not_found"],
            [new ZeeliVaultError("unreachable", "no"), "unreachable"],
            [new ZeeliVaultError("rate_limited", "no", 60), "rate_limited"],
            [new ZeeliVaultError("missing_keys", "no"), "failed"],
            [new Error("boom"), "failed"],
        ] as const) {
            mocks.exchange.mockRejectedValueOnce(error);
            expect(await connectFailure()).toMatchObject({ outcome, target });
        }
        mocks.state.mockRejectedValueOnce(new ZeeliVaultError("invalid_token", "no"));
        expect(await connectFailure()).toMatchObject({ outcome: "invalid_token", target });
        expect(mocks.requestUpdateMany).not.toHaveBeenCalled();
        expect(mocks.linkCreate).not.toHaveBeenCalled();
    });

    it("uses a request once, even when two callbacks race", async () => {
        mocks.requestUpdateMany.mockResolvedValueOnce({ count: 0 });
        expect(await connectFailure()).toMatchObject({ outcome: "used", target });
        expect(mocks.linkCreate).not.toHaveBeenCalled();
    });

    it("removes a second link from Vault when the Environment was connected meanwhile", async () => {
        const duplicate = new Prisma.PrismaClientKnownRequestError("duplicate", { code: "P2002", clientVersion: "7" });
        mocks.linkCreate.mockRejectedValue(duplicate);
        mocks.linkFindUnique.mockResolvedValueOnce({ vaultLinkId: "link-0" });
        mocks.deleteLink.mockRejectedValueOnce(new ZeeliVaultError("unreachable", "down"));
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        expect(await connectFailure()).toMatchObject({ outcome: "already_connected", target });
        expect(mocks.deleteLink).toHaveBeenCalledWith(scope);
        expect(warn).toHaveBeenCalledWith("[ZeeliVault] Could not remove a duplicate link at Zeeli Vault.", "down");

        mocks.linkFindUnique.mockResolvedValueOnce({ vaultLinkId: "link-1" });
        expect(await connectFailure()).toMatchObject({ outcome: "already_connected" });
        mocks.linkFindUnique.mockResolvedValueOnce(null);
        expect(await connectFailure()).toMatchObject({ outcome: "already_connected" });
        expect(mocks.deleteLink).toHaveBeenCalledTimes(1);

        mocks.linkCreate.mockRejectedValueOnce(new Error("database down"));
        await expect(
            zeeliVaultLinkService.completeConnect(session, { state: "state", vaultLinkId: "link-1" }),
        ).rejects.toThrow("database down");
        warn.mockRestore();
    });
});

describe("ZeeliVaultLinkService.recordInstalledLink", () => {
    // completeConnect's duplicate-link test above leaves a persistent rejection on this mock; reset it here.
    beforeEach(() => mocks.linkCreate.mockReset());

    it("verifies the link at Vault and stores it as made through the installation", async () => {
        mocks.linkCreate.mockResolvedValueOnce({});
        const result = await zeeliVaultLinkService.recordInstalledLink("org-1", "user-1", target, "link-1");
        expect(result).toEqual(exchange);
        expect(mocks.exchange).toHaveBeenCalledWith(scope);
        expect(mocks.state).toHaveBeenCalledWith(scope);
        expect(mocks.linkCreate.mock.calls[0][0].data).toEqual({
            environmentId: "env-1",
            vaultLinkId: "link-1",
            vaultOrganizationId: "vorg",
            vaultOrganizationName: "Acme",
            vaultProjectId: "vproj",
            vaultProjectName: "api",
            vaultEnvironmentId: "venv",
            vaultEnvironmentName: "production",
            latestVersion: 7,
            lastCheckedAt: expect.any(Date),
            createdByUserId: "user-1",
            viaInstallation: true,
        });
    });

    it("removes a second link from Vault and refuses as already_connected", async () => {
        const duplicate = new Prisma.PrismaClientKnownRequestError("duplicate", { code: "P2002", clientVersion: "7" });
        mocks.linkCreate.mockRejectedValueOnce(duplicate);
        mocks.linkFindUnique.mockResolvedValueOnce({ vaultLinkId: "link-0" });
        mocks.deleteLink.mockResolvedValueOnce(undefined);
        const error = await zeeliVaultLinkService
            .recordInstalledLink("org-1", "user-1", target, "link-1")
            .catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(ZeeliVaultConnectError);
        expect(error).toMatchObject({ outcome: "already_connected", target });
        expect(mocks.deleteLink).toHaveBeenCalledWith(scope);
    });
});

describe("ZeeliVaultLinkService.disconnect", () => {
    beforeEach(() => {
        mocks.linkFindFirst.mockResolvedValue({ vaultLinkId: "link-1", environment: { projectId: "project-1" } });
    });

    it("removes the link at Vault, then here", async () => {
        expect(await zeeliVaultLinkService.disconnect("org-1", "env-1")).toEqual({ vaultError: undefined });
        expect(mocks.linkFindFirst.mock.calls[0][0].where).toEqual({
            environmentId: "env-1",
            environment: { organizationId: "org-1" },
        });
        expect(mocks.deleteLink).toHaveBeenCalledWith(scope);
        expect(mocks.linkDeleteMany).toHaveBeenCalledWith({ where: { environmentId: "env-1", vaultLinkId: "link-1" } });
        // Hashes of this link's values mean nothing to a later link.
        expect(mocks.appUpdateMany).toHaveBeenCalledWith({
            where: { environmentId: "env-1" },
            data: { vaultDigest: null, vaultDigestVersion: null },
        });
    });

    it("removes the local link even when Vault cannot, and says why", async () => {
        mocks.deleteLink.mockRejectedValueOnce(new ZeeliVaultError("link_not_found", "gone"));
        expect(await zeeliVaultLinkService.disconnect("org-1", "env-1")).toEqual({ vaultError: undefined });
        mocks.deleteLink.mockRejectedValueOnce(new ZeeliVaultError("unreachable", "Zeeli Vault could not be reached."));
        expect(await zeeliVaultLinkService.disconnect("org-1", "env-1")).toEqual({
            vaultError: "Zeeli Vault could not be reached.",
        });
        expect(mocks.linkDeleteMany).toHaveBeenCalledTimes(2);
    });

    it("keeps the link on Fastploy's own failures, and refuses Environments without one", async () => {
        mocks.deleteLink.mockRejectedValueOnce(new Error("FP_ENCRYPTION_KEY environment variable is not set."));
        await expect(zeeliVaultLinkService.disconnect("org-1", "env-1")).rejects.toThrow("FP_ENCRYPTION_KEY");
        mocks.linkFindFirst.mockResolvedValueOnce(null);
        await expect(zeeliVaultLinkService.disconnect("org-1", "env-1")).rejects.toThrow("not connected");
        expect(mocks.linkDeleteMany).not.toHaveBeenCalled();
    });
});

describe("ZeeliVaultLinkService settings", () => {
    it("stores the automatic redeploy choice within the Organization", async () => {
        mocks.linkUpdateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
        await zeeliVaultLinkService.setAutoDeploy("org-1", "env-1", true);
        expect(mocks.linkUpdateMany).toHaveBeenCalledWith({
            where: { environmentId: "env-1", environment: { organizationId: "org-1" } },
            data: { autoDeploy: true },
        });
        await expect(zeeliVaultLinkService.setAutoDeploy("org-2", "env-1", false)).rejects.toThrow("not connected");
    });

    it("reads the link's view within the Organization", async () => {
        mocks.linkFindFirst.mockResolvedValueOnce(null);
        expect(await zeeliVaultLinkService.getView("org-1", "env-1")).toBeNull();
        expect(mocks.linkFindFirst.mock.calls[0][0].where).toEqual({
            environmentId: "env-1",
            environment: { organizationId: "org-1" },
        });
    });
});

describe("ZeeliVaultLinkService.keyNames", () => {
    it("reads the linked environment's key names within the Organization", async () => {
        mocks.linkFindFirst.mockResolvedValueOnce({ vaultLinkId: "link-1", environment: { projectId: "project-1" } });
        expect(await zeeliVaultLinkService.keyNames("org-1", "env-1")).toEqual(["A"]);
        expect(mocks.state).toHaveBeenCalledWith(scope);
        mocks.linkFindFirst.mockResolvedValueOnce(null);
        await expect(zeeliVaultLinkService.keyNames("org-2", "env-1")).rejects.toThrow("not connected");
    });
});

describe("ZeeliVaultLinkService.valuesForDeployment", () => {
    const app = createTestApp({
        id: "app-1",
        projectId: "project-1",
        environmentId: "env-1",
        variables: { A: "app" },
    });
    const link = {
        environmentId: "env-1",
        vaultLinkId: "link-1",
        vaultEnvironmentId: "venv",
        vaultProjectName: "api",
        vaultEnvironmentName: "production",
    };
    const values = [
        { name: "A", value: "vault" },
        { name: "B", value: "line 1\nline 2" },
    ];

    beforeEach(() => {
        vi.stubEnv("FP_ENCRYPTION_KEY", "test-encryption-key");
        mocks.linkFindUnique.mockResolvedValue(link);
        mocks.deploymentFindUnique.mockResolvedValue({ vaultVersion: null, vaultEnvironmentId: null });
        mocks.values.mockResolvedValue({ values, version: 9 });
    });
    afterEach(() => vi.unstubAllEnvs());

    const read = (overrides: Partial<typeof app> = {}) =>
        zeeliVaultLinkService.valuesForDeployment("deployment-1", { ...app, ...overrides });
    const failure = async (overrides: Partial<typeof app> = {}) => {
        const error = await read(overrides).catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(DeploymentFailedException);
        return (error as Error).message;
    };

    it("reads the current values for all keys and records the version, names and keyed hash", async () => {
        expect(await read()).toEqual({
            values: { A: "vault", B: "line 1\nline 2" },
            version: 9,
            projectName: "api",
            environmentName: "production",
        });
        expect(mocks.linkFindUnique).toHaveBeenCalledWith({ where: { environmentId: "env-1" } });
        expect(mocks.values).toHaveBeenCalledWith(scope, { names: undefined, version: undefined });
        expect(mocks.deploymentUpdateMany).toHaveBeenCalledWith({
            where: { id: "deployment-1" },
            data: {
                vaultVersion: 9,
                vaultEnvironmentId: "venv",
                vaultProjectName: "api",
                vaultEnvironmentName: "production",
                vaultDigest: zeeliVaultValuesDigest({ A: "vault", B: "line 1\nline 2" }),
            },
        });
    });

    it("asks only for selected keys", async () => {
        mocks.values.mockResolvedValue({ values: [values[1]], version: 9 });
        expect((await read({ vaultSelection: "SELECTED", vaultKeys: ["B"] }))?.values).toEqual({ B: "line 1\nline 2" });
        expect(mocks.values).toHaveBeenCalledWith(scope, { names: ["B"], version: undefined });
    });

    it("reads nothing for Apps without Vault values or Environments without a link", async () => {
        expect(await read({ vaultSelection: "NONE" })).toBeUndefined();
        expect(await read({ appType: "POSTGRES" })).toBeUndefined();
        expect(await read({ vaultSelection: "SELECTED", vaultKeys: [] })).toBeUndefined();
        mocks.linkFindUnique.mockResolvedValueOnce(null);
        expect(await read()).toBeUndefined();
        expect(mocks.values).not.toHaveBeenCalled();
        expect(mocks.deploymentUpdateMany).not.toHaveBeenCalled();
    });

    it("reads the version a roll back recorded, and says when Vault no longer keeps it", async () => {
        mocks.deploymentFindUnique.mockResolvedValue({ vaultVersion: 4, vaultEnvironmentId: "venv" });
        mocks.values.mockResolvedValueOnce({ values, version: 4 });
        expect((await read())?.version).toBe(4);
        expect(mocks.values).toHaveBeenCalledWith(scope, { names: undefined, version: 4 });

        mocks.values.mockRejectedValueOnce(new ZeeliVaultError("version_unavailable", "pruned"));
        expect(await failure()).toBe(
            "Zeeli Vault version 4 is no longer retained. Deploy the current version instead.",
        );
    });

    it("refuses a recorded version of another Vault environment", async () => {
        mocks.deploymentFindUnique.mockResolvedValue({ vaultVersion: 4, vaultEnvironmentId: "old-venv" });
        expect(await failure()).toBe(
            "This Deployment read another Zeeli Vault environment. Deploy the current version instead.",
        );
        expect(mocks.values).not.toHaveBeenCalled();
    });

    it.each([
        ["unreachable", "Zeeli Vault could not be reached."],
        ["rate_limited", "Zeeli Vault is limiting requests. Try again in 30 seconds."],
        ["link_not_found", "Zeeli Vault no longer has this link. Connect Zeeli Vault again."],
        ["invalid_token", "Zeeli Vault did not accept Fastploy's identity token."],
        ["missing_keys", "These keys have no value: B"],
    ] as const)("fails the Deployment when Vault answers %s", async (code, message) => {
        mocks.values.mockRejectedValueOnce(new ZeeliVaultError(code, message));
        expect(await failure()).toBe(`Zeeli Vault variables could not be read. ${message}`);
        expect(mocks.deploymentUpdateMany).not.toHaveBeenCalled();
    });

    it("reads again exactly what a Deployment delivered, for a Server that joined since", async () => {
        const map = { A: "vault", B: "line 1\nline 2" };
        const delivered = { vaultVersion: 4, vaultEnvironmentId: "venv", vaultDigest: zeeliVaultValuesDigest(map) };
        const again = (overrides: { vaultEnvironmentId?: string; vaultDigest?: string | null } = {}) =>
            zeeliVaultLinkService.deliveredValues(app, { ...delivered, ...overrides });
        expect(await again()).toEqual(map);
        expect(mocks.values).toHaveBeenCalledWith(scope, { names: undefined, version: 4 });
        expect(mocks.deploymentUpdateMany).not.toHaveBeenCalled();

        await expect(again({ vaultDigest: "other" })).rejects.toThrow("no longer returns the variables");
        mocks.values.mockClear();
        await expect(again({ vaultEnvironmentId: "old-venv" })).rejects.toThrow("no longer connected");
        mocks.linkFindUnique.mockResolvedValueOnce(null);
        await expect(again()).rejects.toThrow("no longer connected");
        expect(await again({ vaultDigest: null })).toBeUndefined();
        expect(mocks.values).not.toHaveBeenCalled();
    });

    it("passes Fastploy's own failures through, so the Deployment is retried", async () => {
        mocks.values.mockRejectedValueOnce(new Error("FP_ENCRYPTION_KEY environment variable is not set."));
        await expect(read()).rejects.toThrow("FP_ENCRYPTION_KEY");
    });
});
