import { createHash } from "node:crypto";

const mocks = vi.hoisted(() => ({
    installationFindUnique: vi.fn(),
    installationUpsert: vi.fn(),
    installationDelete: vi.fn(),
    requestDeleteMany: vi.fn(),
    requestCreate: vi.fn(),
    requestFindUnique: vi.fn(),
    requestUpdateMany: vi.fn(),
    organizationFindUniqueOrThrow: vi.fn(),
    userFindUnique: vi.fn(),
    environmentFindFirst: vi.fn(),
    linkFindMany: vi.fn(),
    linkDeleteMany: vi.fn(),
    appUpdateMany: vi.fn(),
    installUrl: vi.fn(),
    catalog: vi.fn(),
    linkThroughInstallation: vi.fn(),
    removeInstallation: vi.fn(),
    recordInstalledLink: vi.fn(),
}));

vi.mock("@/server/adapters/db.client", () => {
    const tx = {
        zeeliVaultInstallRequest: { updateMany: mocks.requestUpdateMany },
        zeeliVaultInstallation: { upsert: mocks.installationUpsert },
    };
    return {
        default: {
            client: {
                organization: { findUniqueOrThrow: mocks.organizationFindUniqueOrThrow },
                user: { findUnique: mocks.userFindUnique },
                environment: { findFirst: mocks.environmentFindFirst },
                zeeliVaultInstallation: {
                    findUnique: mocks.installationFindUnique,
                    delete: mocks.installationDelete,
                },
                zeeliVaultInstallRequest: {
                    deleteMany: mocks.requestDeleteMany,
                    create: mocks.requestCreate,
                    findUnique: mocks.requestFindUnique,
                },
                zeeliVaultLink: { findMany: mocks.linkFindMany, deleteMany: mocks.linkDeleteMany },
                app: { updateMany: mocks.appUpdateMany },
                $transaction: (work: ((client: typeof tx) => Promise<unknown>) | Promise<unknown>[]) =>
                    Array.isArray(work) ? Promise.all(work) : work(tx),
            },
        },
    };
});
vi.mock("@/server/adapters/zeeli-vault.adapter", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@/server/adapters/zeeli-vault.adapter")>()),
    default: {
        installUrl: mocks.installUrl,
        catalog: mocks.catalog,
        linkThroughInstallation: mocks.linkThroughInstallation,
        removeInstallation: mocks.removeInstallation,
    },
}));
vi.mock("@/server/connections/zeeli-vault-link.service", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@/server/connections/zeeli-vault-link.service")>()),
    default: { recordInstalledLink: mocks.recordInstalledLink },
}));
vi.mock("@/server/platform/token-issuer.service", () => ({ default: {} }));

import { ZeeliVaultError } from "@/server/adapters/zeeli-vault.adapter";
import zeeliVaultInstallationService from "@/server/connections/zeeli-vault-installation.service";
import { ZeeliVaultConnectError } from "@/server/connections/zeeli-vault-link.service";

const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const session = { organizationId: "org-1", userId: "user-1", email: "ada@example.com" };

beforeEach(() => vi.clearAllMocks());

describe("ZeeliVaultInstallationService.getView", () => {
    const installation = {
        organizationId: "org-1",
        vaultInstallationId: "install-1",
        vaultOrganizationName: "Acme Vault",
        createdAt: new Date("2026-09-01T00:00:00Z"),
    };

    it("returns null without an installation", async () => {
        mocks.installationFindUnique.mockResolvedValueOnce(null);
        expect(await zeeliVaultInstallationService.getView("org-1")).toBeNull();
        expect(mocks.catalog).not.toHaveBeenCalled();
    });

    it("reads what the installation reaches from Vault", async () => {
        mocks.installationFindUnique.mockResolvedValueOnce(installation);
        mocks.catalog.mockResolvedValueOnce({
            organization: { id: "vorg", name: "Acme Vault" },
            selection: "selected",
            projects: [
                { id: "p1", name: "Shop", environments: [] },
                { id: "p2", name: "Blog", environments: [] },
            ],
        });
        expect(await zeeliVaultInstallationService.getView("org-1")).toEqual({
            vaultOrganizationName: "Acme Vault",
            createdAt: installation.createdAt,
            reach: { selection: "selected", projectNames: ["Shop", "Blog"] },
        });
        expect(mocks.catalog).toHaveBeenCalledWith({ organizationId: "org-1", vaultInstallationId: "install-1" });
    });

    it("reports why Vault could not be read", async () => {
        mocks.installationFindUnique.mockResolvedValueOnce(installation);
        mocks.catalog.mockRejectedValueOnce(new ZeeliVaultError("unreachable", "Zeeli Vault could not be reached."));
        expect(await zeeliVaultInstallationService.getView("org-1")).toEqual({
            vaultOrganizationName: "Acme Vault",
            createdAt: installation.createdAt,
            problem: "Zeeli Vault could not be reached.",
        });
    });

    it("passes through Fastploy's own failures", async () => {
        mocks.installationFindUnique.mockResolvedValueOnce(installation);
        mocks.catalog.mockRejectedValueOnce(new Error("database down"));
        await expect(zeeliVaultInstallationService.getView("org-1")).rejects.toThrow("database down");
    });
});

describe("ZeeliVaultInstallationService.startInstall", () => {
    beforeEach(() => {
        mocks.organizationFindUniqueOrThrow.mockResolvedValue({ name: "Acme" });
        mocks.userFindUnique.mockResolvedValue({ name: "Ada Lovelace" });
        mocks.installUrl.mockResolvedValue("https://vault.test/connect/fastploy?install=jwt");
    });

    it("stores only the state's hash, bound to the user and Organization for ten minutes", async () => {
        const before = Date.now();
        expect(await zeeliVaultInstallationService.startInstall(session)).toBe(
            "https://vault.test/connect/fastploy?install=jwt",
        );
        const [{ state, ...names }] = mocks.installUrl.mock.calls[0];
        expect(names).toEqual({ organizationId: "org-1", organizationName: "Acme", requestedBy: "Ada Lovelace" });
        expect(Buffer.from(state, "base64url")).toHaveLength(32);
        const { data } = mocks.requestCreate.mock.calls[0][0];
        expect(data).toMatchObject({ stateDigest: digest(state), organizationId: "org-1", userId: "user-1" });
        expect(JSON.stringify(data)).not.toContain(state);
        expect(data.expiresAt.getTime() - before).toBeGreaterThanOrEqual(10 * 60_000);
        expect(data.expiresAt.getTime() - Date.now()).toBeLessThanOrEqual(10 * 60_000);
        expect(mocks.requestDeleteMany).toHaveBeenCalledWith({ where: { expiresAt: { lt: expect.any(Date) } } });
    });

    it("names the requester by email without a display name", async () => {
        mocks.userFindUnique.mockResolvedValue(null);
        await zeeliVaultInstallationService.startInstall(session);
        expect(mocks.installUrl.mock.calls[0][0].requestedBy).toBe("ada@example.com");
    });
});

describe("ZeeliVaultInstallationService.completeInstall", () => {
    const input = { state: "state", vaultInstallationId: "install-1" };

    function installRequest(overrides: Record<string, unknown> = {}) {
        return {
            id: "request-1",
            userId: "user-1",
            organizationId: "org-1",
            consumedAt: null,
            expiresAt: new Date(Date.now() + 60_000),
            ...overrides,
        };
    }

    async function completeFailure() {
        const error = await zeeliVaultInstallationService
            .completeInstall(session, input)
            .catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(ZeeliVaultConnectError);
        return error as ZeeliVaultConnectError;
    }

    beforeEach(() => {
        mocks.requestFindUnique.mockResolvedValue(installRequest());
        mocks.requestUpdateMany.mockResolvedValue({ count: 1 });
        mocks.catalog.mockResolvedValue({
            organization: { id: "vorg", name: "Acme Vault" },
            selection: "all",
            projects: [],
        });
    });

    it("rejects an unknown state or one of another user or Organization", async () => {
        mocks.requestFindUnique.mockResolvedValueOnce(null);
        expect(await completeFailure()).toMatchObject({ outcome: "invalid" });
        mocks.requestFindUnique.mockResolvedValueOnce(installRequest({ userId: "someone-else" }));
        expect(await completeFailure()).toMatchObject({ outcome: "invalid" });
        mocks.requestFindUnique.mockResolvedValueOnce(installRequest({ organizationId: "org-2" }));
        expect(await completeFailure()).toMatchObject({ outcome: "invalid" });
        expect(mocks.catalog).not.toHaveBeenCalled();
    });

    it("rejects a used or expired request before reading the catalog", async () => {
        mocks.requestFindUnique.mockResolvedValueOnce(installRequest({ consumedAt: new Date() }));
        expect(await completeFailure()).toMatchObject({ outcome: "used" });
        mocks.requestFindUnique.mockResolvedValueOnce(installRequest({ expiresAt: new Date(Date.now() - 1) }));
        expect(await completeFailure()).toMatchObject({ outcome: "expired" });
        expect(mocks.catalog).not.toHaveBeenCalled();
    });

    it("maps a failed catalog read to the connect outcome, and logs why", async () => {
        const log = vi.spyOn(console, "error").mockImplementation(() => {});
        for (const [error, outcome] of [
            [new ZeeliVaultError("invalid_token", "no"), "invalid_token"],
            [new ZeeliVaultError("rate_limited", "no", 60), "rate_limited"],
            [new ZeeliVaultError("unreachable", "no"), "unreachable"],
            [new ZeeliVaultError("installation_not_found", "no"), "failed"],
            [new Error("boom"), "failed"],
        ] as const) {
            mocks.catalog.mockRejectedValueOnce(error);
            expect(await completeFailure()).toMatchObject({ outcome });
        }
        expect(mocks.requestUpdateMany).not.toHaveBeenCalled();
        expect(log).toHaveBeenLastCalledWith("[ZeeliVault] Reading a new installation's catalog failed.", "boom");
        log.mockRestore();
    });

    it("upserts the installation inside a transaction that consumes the request once", async () => {
        mocks.catalog.mockResolvedValueOnce({
            organization: { id: "vorg", name: "Acme Vault" },
            selection: "all",
            projects: [],
        });
        await zeeliVaultInstallationService.completeInstall(session, input);

        expect(mocks.requestFindUnique.mock.calls[0][0].where).toEqual({ stateDigest: digest("state") });
        expect(mocks.catalog).toHaveBeenCalledWith({ organizationId: "org-1", vaultInstallationId: "install-1" });
        expect(mocks.requestUpdateMany.mock.calls[0][0].where).toMatchObject({ id: "request-1", consumedAt: null });
        expect(mocks.installationUpsert.mock.calls[0][0]).toEqual({
            where: { organizationId: "org-1" },
            create: {
                organizationId: "org-1",
                vaultInstallationId: "install-1",
                vaultOrganizationId: "vorg",
                vaultOrganizationName: "Acme Vault",
                createdByUserId: "user-1",
            },
            update: {
                vaultInstallationId: "install-1",
                vaultOrganizationId: "vorg",
                vaultOrganizationName: "Acme Vault",
                createdByUserId: "user-1",
            },
        });
    });

    it("falls back to a generic Vault organization name", async () => {
        mocks.catalog.mockResolvedValueOnce({
            organization: { id: "vorg", name: null },
            selection: "all",
            projects: [],
        });
        await zeeliVaultInstallationService.completeInstall(session, input);
        expect(mocks.installationUpsert.mock.calls[0][0].create.vaultOrganizationName).toBe("Zeeli Vault");
    });

    it("uses a request only once, even when two callbacks race", async () => {
        mocks.requestUpdateMany.mockResolvedValueOnce({ count: 0 });
        expect(await completeFailure()).toMatchObject({ outcome: "used" });
        expect(mocks.installationUpsert).not.toHaveBeenCalled();
    });
});

describe("ZeeliVaultInstallationService.disconnect", () => {
    beforeEach(() => {
        mocks.installationFindUnique.mockResolvedValue({ organizationId: "org-1", vaultInstallationId: "install-1" });
        mocks.linkFindMany.mockResolvedValue([{ environmentId: "env-1" }, { environmentId: "env-2" }]);
        mocks.removeInstallation.mockResolvedValue(undefined);
    });

    it("removes at Vault, then the installed links, App vault digests and the installation here", async () => {
        expect(await zeeliVaultInstallationService.disconnect("org-1")).toEqual({ vaultError: undefined });
        expect(mocks.removeInstallation).toHaveBeenCalledWith({
            organizationId: "org-1",
            vaultInstallationId: "install-1",
        });
        expect(mocks.linkFindMany.mock.calls[0][0].where).toEqual({
            viaInstallation: true,
            environment: { organizationId: "org-1" },
        });
        expect(mocks.linkDeleteMany).toHaveBeenCalledWith({
            where: { viaInstallation: true, environment: { organizationId: "org-1" } },
        });
        expect(mocks.appUpdateMany).toHaveBeenCalledWith({
            where: { environmentId: { in: ["env-1", "env-2"] } },
            data: { vaultDigest: null, vaultDigestVersion: null },
        });
        expect(mocks.installationDelete).toHaveBeenCalledWith({ where: { organizationId: "org-1" } });
    });

    it("tolerates an installation already removed at Vault", async () => {
        mocks.removeInstallation.mockRejectedValueOnce(new ZeeliVaultError("installation_not_found", "gone"));
        expect(await zeeliVaultInstallationService.disconnect("org-1")).toEqual({ vaultError: undefined });
        expect(mocks.installationDelete).toHaveBeenCalled();
    });

    it("reports other Vault errors but still removes locally", async () => {
        mocks.removeInstallation.mockRejectedValueOnce(
            new ZeeliVaultError("unreachable", "Zeeli Vault could not be reached."),
        );
        expect(await zeeliVaultInstallationService.disconnect("org-1")).toEqual({
            vaultError: "Zeeli Vault could not be reached.",
        });
        expect(mocks.installationDelete).toHaveBeenCalled();
    });

    it("refuses an Organization without an installation, and passes Fastploy's own failures through", async () => {
        mocks.installationFindUnique.mockResolvedValueOnce(null);
        await expect(zeeliVaultInstallationService.disconnect("org-1")).rejects.toThrow("not installed");
        mocks.removeInstallation.mockRejectedValueOnce(new Error("database down"));
        await expect(zeeliVaultInstallationService.disconnect("org-1")).rejects.toThrow("database down");
        expect(mocks.installationDelete).not.toHaveBeenCalled();
    });
});

describe("ZeeliVaultInstallationService.choices", () => {
    it("returns null without an installation", async () => {
        mocks.installationFindUnique.mockResolvedValueOnce(null);
        expect(await zeeliVaultInstallationService.choices("org-1")).toBeNull();
        expect(mocks.catalog).not.toHaveBeenCalled();
    });

    it("flattens the reached projects and environments", async () => {
        mocks.installationFindUnique.mockResolvedValueOnce({
            organizationId: "org-1",
            vaultInstallationId: "install-1",
        });
        mocks.catalog.mockResolvedValueOnce({
            organization: { id: "vorg", name: "Acme" },
            selection: "selected",
            projects: [
                {
                    id: "p1",
                    name: "Shop",
                    environments: [
                        { id: "e1", name: "Production" },
                        { id: "e2", name: "Staging" },
                    ],
                },
                { id: "p2", name: "Blog", environments: [] },
            ],
        });
        expect(await zeeliVaultInstallationService.choices("org-1")).toEqual([
            { projectId: "p1", projectName: "Shop", environmentId: "e1", environmentName: "Production" },
            { projectId: "p1", projectName: "Shop", environmentId: "e2", environmentName: "Staging" },
        ]);
    });
});

describe("ZeeliVaultInstallationService.linkEnvironment", () => {
    const environment = {
        id: "env-1",
        name: "Production",
        slug: "production",
        projectId: "project-1",
        project: { name: "Shop" },
        zeeliVaultLink: null as { vaultProjectName: string; vaultEnvironmentName: string } | null,
    };

    beforeEach(() => {
        mocks.installationFindUnique.mockResolvedValue({ organizationId: "org-1", vaultInstallationId: "install-1" });
        mocks.environmentFindFirst.mockResolvedValue(environment);
        mocks.userFindUnique.mockResolvedValue({ name: "Ada Lovelace" });
        mocks.catalog.mockResolvedValue({
            organization: { id: "vorg", name: "Acme" },
            selection: "all",
            projects: [{ id: "p1", name: "Shop", environments: [{ id: "e1", name: "Production" }] }],
        });
        mocks.linkThroughInstallation.mockResolvedValue({
            linkId: "link-1",
            organization: { id: "vorg", name: "Acme" },
            project: { id: "p1", name: "Shop" },
            environment: { id: "e1", name: "Production" },
        });
        mocks.recordInstalledLink.mockResolvedValue({
            project: { id: "p1", name: "Shop" },
            environment: { id: "e1", name: "Production" },
        });
    });

    it("returns the existing link unchanged, without asking Vault again", async () => {
        mocks.environmentFindFirst.mockResolvedValueOnce({
            ...environment,
            zeeliVaultLink: { vaultProjectName: "Shop", vaultEnvironmentName: "Production" },
        });
        expect(await zeeliVaultInstallationService.linkEnvironment(session, "env-1", {})).toEqual({
            vaultProjectName: "Shop",
            vaultEnvironmentName: "Production",
        });
        expect(mocks.catalog).not.toHaveBeenCalled();
        expect(mocks.linkThroughInstallation).not.toHaveBeenCalled();
    });

    it("matches the Vault project and environment named like the Fastploy Project and Environment", async () => {
        expect(await zeeliVaultInstallationService.linkEnvironment(session, "env-1", {})).toEqual({
            vaultProjectName: "Shop",
            vaultEnvironmentName: "Production",
        });
        expect(mocks.linkThroughInstallation).toHaveBeenCalledWith(
            { organizationId: "org-1", vaultInstallationId: "install-1" },
            {
                vaultProjectId: "p1",
                vaultEnvironmentId: "e1",
                fastploy: {
                    projectId: "project-1",
                    projectName: "Shop",
                    environmentId: "env-1",
                    environmentName: "Production",
                    requestedBy: "Ada Lovelace",
                },
            },
        );
        expect(mocks.recordInstalledLink).toHaveBeenCalledWith(
            "org-1",
            "user-1",
            { projectId: "project-1", environmentId: "env-1" },
            "link-1",
        );
    });

    it("uses an explicit choice instead of matching", async () => {
        await zeeliVaultInstallationService.linkEnvironment(session, "env-1", {
            vaultProjectId: "p9",
            vaultEnvironmentId: "e9",
        });
        expect(mocks.linkThroughInstallation.mock.calls[0][1]).toMatchObject({
            vaultProjectId: "p9",
            vaultEnvironmentId: "e9",
        });
    });

    it("throws the match's problem when nothing is chosen and nothing matches", async () => {
        mocks.catalog.mockResolvedValueOnce({
            organization: { id: "vorg", name: "Acme" },
            selection: "all",
            projects: [],
        });
        await expect(zeeliVaultInstallationService.linkEnvironment(session, "env-1", {})).rejects.toThrow(
            "No Vault project the installation reaches is named Shop.",
        );
        expect(mocks.linkThroughInstallation).not.toHaveBeenCalled();
    });

    it("refuses an Environment of another Organization", async () => {
        mocks.environmentFindFirst.mockResolvedValueOnce(null);
        await expect(zeeliVaultInstallationService.linkEnvironment(session, "env-1", {})).rejects.toThrow(
            "Environment not found.",
        );
    });

    it("refuses an Organization without an installation", async () => {
        mocks.installationFindUnique.mockResolvedValueOnce(null);
        await expect(zeeliVaultInstallationService.linkEnvironment(session, "env-1", {})).rejects.toThrow(
            "not installed",
        );
    });
});
