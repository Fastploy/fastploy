const mocks = vi.hoisted(() => ({
    linkFindMany: vi.fn(),
    linkUpdateMany: vi.fn(),
    appFindMany: vi.fn(),
    appUpdateMany: vi.fn(),
    deploymentFindFirst: vi.fn(),
    state: vi.fn(),
    values: vi.fn(),
    buildAndDeploy: vi.fn(),
    scheduleJob: vi.fn(),
    cancelJob: vi.fn(),
}));

vi.mock("@/server/adapters/db.client", () => ({
    default: {
        client: {
            zeeliVaultLink: { findMany: mocks.linkFindMany, updateMany: mocks.linkUpdateMany },
            app: { findMany: mocks.appFindMany, updateMany: mocks.appUpdateMany },
            appDeployment: { findFirst: mocks.deploymentFindFirst },
            $transaction: (operations: Promise<unknown>[]) => Promise.all(operations),
        },
    },
}));
vi.mock("@/server/adapters/zeeli-vault.adapter", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@/server/adapters/zeeli-vault.adapter")>()),
    default: { state: mocks.state, values: mocks.values },
}));
vi.mock("@/server/platform/token-issuer.service", () => ({ default: {} }));
vi.mock("@/server/apps/app.service", () => ({ default: { buildAndDeploy: mocks.buildAndDeploy } }));
vi.mock("./schedule.service", () => ({ default: { scheduleJob: mocks.scheduleJob, cancelJob: mocks.cancelJob } }));

import { ZeeliVaultError } from "@/server/adapters/zeeli-vault.adapter";
import { zeeliVaultValuesDigest } from "@/server/connections/zeeli-vault.utils";
import zeeliVaultChangeWatchService from "./zeeli-vault-change-watch.service";

const link = (environmentId: string, overrides: Record<string, unknown> = {}) => ({
    environmentId,
    vaultLinkId: `link-${environmentId}`,
    autoDeploy: false,
    latestVersion: 5,
    disconnectedAt: null,
    environment: { projectId: "project-1", organizationId: "org-1" },
    ...overrides,
});
const app = (id: string, overrides: Record<string, unknown> = {}) => ({
    id,
    appType: "APP",
    vaultSelection: "ALL",
    vaultKeys: [] as string[],
    ...overrides,
});
const vaultValues = [
    { name: "A", value: "1" },
    { name: "B", value: "2" },
];
const linkUpdates = () => mocks.linkUpdateMany.mock.calls.map(([call]) => call);

describe("ZeeliVaultChangeWatchService", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.stubEnv("FP_ENCRYPTION_KEY", "test-encryption-key");
        mocks.state.mockResolvedValue({ version: 5, updatedAt: "2026-09-23T12:00:00Z", keys: ["A", "B"] });
        mocks.values.mockResolvedValue({ values: vaultValues, version: 6 });
        mocks.appFindMany.mockResolvedValue([]);
        mocks.buildAndDeploy.mockResolvedValue("deployment");
    });
    afterEach(() => vi.unstubAllEnvs());

    it("checks every minute", () => {
        zeeliVaultChangeWatchService.configure();
        expect(mocks.cancelJob).toHaveBeenCalledWith("zeeli-vault-changes");
        expect(mocks.scheduleJob).toHaveBeenCalledWith(
            "zeeli-vault-changes",
            "* * * * *",
            expect.any(Function),
            300_000,
        );
    });

    it("reads no values when the version is unchanged and every App is hashed", async () => {
        mocks.linkFindMany.mockResolvedValue([link("env-1")]);
        mocks.appFindMany.mockResolvedValue([
            app("db", { appType: "POSTGRES" }),
            app("none", { vaultSelection: "NONE" }),
        ]);

        await zeeliVaultChangeWatchService.checkAll();

        expect(mocks.state).toHaveBeenCalledWith({
            vaultLinkId: "link-env-1",
            organizationId: "org-1",
            projectId: "project-1",
            environmentId: "env-1",
        });
        expect(mocks.appFindMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: {
                    environmentId: "env-1",
                    deletionStatus: null,
                    OR: [{ vaultDigestVersion: null }, { vaultDigestVersion: { not: 5 } }],
                },
            }),
        );
        expect(mocks.values).not.toHaveBeenCalled();
        expect(mocks.appUpdateMany).not.toHaveBeenCalled();
        expect(linkUpdates()).toEqual([
            {
                where: { environmentId: "env-1", vaultLinkId: "link-env-1" },
                data: { latestVersion: 5, lastCheckedAt: expect.any(Date), lastError: null, disconnectedAt: null },
            },
        ]);
    });

    it("hashes each App's selection once per change and leaves redeploying to people", async () => {
        mocks.linkFindMany.mockResolvedValue([link("env-1")]);
        mocks.state.mockResolvedValue({ version: 6, updatedAt: "2026-09-23T12:00:00Z", keys: ["A", "B"] });
        mocks.appFindMany.mockResolvedValue([
            app("all"),
            app("some", { vaultSelection: "SELECTED", vaultKeys: ["B"] }),
        ]);

        await zeeliVaultChangeWatchService.checkAll();

        expect(mocks.values).toHaveBeenCalledTimes(1);
        expect(mocks.appUpdateMany).toHaveBeenCalledWith({
            where: { id: "all", vaultSelection: "ALL", vaultKeys: { equals: [] } },
            data: { vaultDigest: zeeliVaultValuesDigest({ A: "1", B: "2" }), vaultDigestVersion: 6 },
        });
        expect(mocks.appUpdateMany).toHaveBeenCalledWith({
            where: { id: "some", vaultSelection: "SELECTED", vaultKeys: { equals: ["B"] } },
            data: { vaultDigest: zeeliVaultValuesDigest({ B: "2" }), vaultDigestVersion: 6 },
        });
        expect(linkUpdates()[0].data.latestVersion).toBe(6);
        expect(mocks.deploymentFindFirst).not.toHaveBeenCalled();
        expect(mocks.buildAndDeploy).not.toHaveBeenCalled();
    });

    it("redeploys only Apps whose running Deployment delivered other values when the Environment asks", async () => {
        mocks.linkFindMany.mockResolvedValue([link("env-1", { autoDeploy: true })]);
        mocks.appFindMany.mockResolvedValue([app("changed"), app("same"), app("never"), app("deploying")]);
        const current = zeeliVaultValuesDigest({ A: "1", B: "2" });
        const deployments: Record<string, unknown> = {
            changed: { status: "APPLIED", vaultDigest: "older" },
            same: { status: "APPLIED", vaultDigest: current },
            never: null,
            deploying: { status: "BUILDING", vaultDigest: null },
        };
        mocks.deploymentFindFirst.mockImplementation(
            async ({ where }: { where: { appId: string } }) => deployments[where.appId],
        );

        await zeeliVaultChangeWatchService.checkAll();

        expect(mocks.buildAndDeploy).toHaveBeenCalledExactlyOnceWith("changed", false, undefined, undefined, {
            trigger: "vault",
            triggeredBy: null,
        });
        expect(mocks.deploymentFindFirst).toHaveBeenCalledWith(
            expect.objectContaining({
                where: {
                    appId: "changed",
                    status: { in: ["APPLIED", "DEPLOYING", "PENDING", "BUILDING"] },
                },
                orderBy: { sequence: "desc" },
            }),
        );
    });

    it("hashes a new selection without redeploying when Vault did not change", async () => {
        mocks.linkFindMany.mockResolvedValue([link("env-1", { autoDeploy: true, latestVersion: 6 })]);
        mocks.state.mockResolvedValue({ version: 6, updatedAt: "2026-09-23T12:00:00Z", keys: ["A", "B"] });
        mocks.appFindMany.mockResolvedValue([app("reselected")]);

        await zeeliVaultChangeWatchService.checkAll();

        expect(mocks.appUpdateMany).toHaveBeenCalledTimes(1);
        expect(mocks.buildAndDeploy).not.toHaveBeenCalled();
    });

    it("logs a redeploy that could not start", async () => {
        const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
        mocks.linkFindMany.mockResolvedValue([link("env-1", { autoDeploy: true })]);
        mocks.appFindMany.mockResolvedValue([app("changed")]);
        mocks.deploymentFindFirst.mockResolvedValue({ status: "APPLIED", vaultDigest: "older" });
        mocks.buildAndDeploy.mockRejectedValue(new Error("restore running"));

        await zeeliVaultChangeWatchService.checkAll();
        await new Promise((resolve) => setImmediate(resolve));

        expect(error).toHaveBeenCalledWith(
            "[ZeeliVault] Redeploying App changed after a Vault change failed.",
            expect.any(Error),
        );
        error.mockRestore();
    });

    it("marks a link Vault removed as disconnected, and checks the other Environments", async () => {
        const removedAt = new Date("2026-09-23T10:00:00Z");
        mocks.linkFindMany.mockResolvedValue([
            link("env-1"),
            link("env-2", { disconnectedAt: removedAt }),
            link("env-3"),
        ]);
        mocks.state
            .mockRejectedValueOnce(new ZeeliVaultError("link_not_found", "Zeeli Vault no longer has this link."))
            .mockRejectedValueOnce(new ZeeliVaultError("link_not_found", "Zeeli Vault no longer has this link."))
            .mockRejectedValueOnce(new ZeeliVaultError("unreachable", "Zeeli Vault could not be reached."));

        await zeeliVaultChangeWatchService.checkAll();

        expect(linkUpdates()).toEqual([
            {
                where: { environmentId: "env-1", vaultLinkId: "link-env-1" },
                data: {
                    lastCheckedAt: expect.any(Date),
                    lastError: "Zeeli Vault no longer has this link.",
                    disconnectedAt: expect.any(Date),
                },
            },
            {
                where: { environmentId: "env-2", vaultLinkId: "link-env-2" },
                data: expect.objectContaining({ disconnectedAt: removedAt }),
            },
            {
                where: { environmentId: "env-3", vaultLinkId: "link-env-3" },
                data: { lastCheckedAt: expect.any(Date), lastError: "Zeeli Vault could not be reached." },
            },
        ]);
    });

    it("stops the pass while Vault limits requests", async () => {
        mocks.linkFindMany.mockResolvedValue([link("env-1"), link("env-2")]);
        mocks.state.mockRejectedValueOnce(
            new ZeeliVaultError("rate_limited", "Zeeli Vault is limiting requests. Try again in 30 seconds.", 30),
        );

        await zeeliVaultChangeWatchService.checkAll();

        expect(mocks.state).toHaveBeenCalledTimes(1);
        expect(linkUpdates()).toEqual([
            {
                where: { environmentId: "env-1", vaultLinkId: "link-env-1" },
                data: {
                    lastCheckedAt: expect.any(Date),
                    lastError: "Zeeli Vault is limiting requests. Try again in 30 seconds.",
                },
            },
        ]);
        expect(mocks.linkFindMany).toHaveBeenCalledWith(
            expect.objectContaining({ orderBy: { lastCheckedAt: { sort: "asc", nulls: "first" } } }),
        );
    });

    it("records Fastploy's own failures without their details", async () => {
        const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
        mocks.linkFindMany.mockResolvedValue([link("env-1")]);
        mocks.appFindMany.mockRejectedValue(new Error("connection refused"));

        await zeeliVaultChangeWatchService.checkAll();

        expect(linkUpdates()[0].data).toEqual({
            lastCheckedAt: expect.any(Date),
            lastError: "Zeeli Vault could not be checked.",
        });
        expect(error).toHaveBeenCalledWith("[ZeeliVault] Checking Environment env-1 failed.", expect.any(Error));
        error.mockRestore();
    });

    it("recovers from a failed pass; the scheduler keeps passes from overlapping", async () => {
        const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
        mocks.linkFindMany.mockRejectedValueOnce(new Error("database down"));

        await zeeliVaultChangeWatchService.checkAll();
        expect(error).toHaveBeenCalledWith("[ZeeliVault] Checking for changes failed.", expect.any(Error));
        mocks.linkFindMany.mockResolvedValue([]);
        await zeeliVaultChangeWatchService.checkAll();
        expect(mocks.linkFindMany).toHaveBeenCalledTimes(2);
        error.mockRestore();
    });
});
