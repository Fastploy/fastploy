import type { GitHubAppInstallation } from "@prisma/client";
import dataAccess from "@/server/adapters/db.client";
import githubAppAdapter, { GitHubRequestError } from "@/server/adapters/github-app.adapter";
import { liveChanges } from "../utils/live-changes.utils";
import service from "./github-installation.service";

vi.mock("../utils/live-changes.utils", () => ({ liveChanges: { publish: vi.fn() } }));
vi.mock("@/server/adapters/db.client", () => ({
    default: {
        client: {
            gitHubAppInstallation: {
                findMany: vi.fn(),
                findFirst: vi.fn(),
                findUnique: vi.fn(),
                updateMany: vi.fn(),
                deleteMany: vi.fn(),
            },
        },
    },
}));
const db = vi.mocked(dataAccess.client.gitHubAppInstallation);
const record: GitHubAppInstallation = {
    id: "local",
    organizationId: "org-a",
    installationId: "123",
    accountLogin: "old-login",
    accountType: "User",
    repositorySelection: "all",
    suspendedAt: null,
    removedAt: null,
    permissions: {},
    createdAt: new Date(0),
    updatedAt: new Date(0),
};
const remote = {
    id: 123,
    account: { id: 7, login: "new-login", type: "User" },
    repository_selection: "selected",
    suspended_at: null,
    permissions: { contents: "read", deployments: "write" },
    html_url: "https://github.com/settings/installations/123",
};

describe("GitHub installation reconciliation", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        db.findMany.mockResolvedValue([record]);
        db.findUnique.mockResolvedValue(record);
        db.updateMany.mockResolvedValue({ count: 1 });
        db.deleteMany.mockResolvedValue({ count: 1 });
        vi.spyOn(githubAppAdapter, "getInstallation").mockResolvedValue(remote);
    });
    afterEach(() => vi.restoreAllMocks());

    it("reads a render-safe snapshot without contacting GitHub, writing or telling open pages", async () => {
        expect(await service.getSnapshot("org-a")).toEqual([expect.objectContaining({ connectionStatus: "checking" })]);
        expect(githubAppAdapter.getInstallation).not.toHaveBeenCalled();
        expect(db.updateMany).not.toHaveBeenCalled();
        expect(liveChanges.publish).not.toHaveBeenCalled();
    });

    it("uses provider status, permissions selection and management URL", async () => {
        expect(await service.refresh("org-a")).toEqual([
            expect.objectContaining({
                accountLogin: "new-login",
                connectionStatus: "connected",
                repositorySelection: "selected",
                managementUrl: remote.html_url,
            }),
        ]);
        expect(db.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { organizationId: "org-a" } }));
        expect(db.updateMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: { id: "local", organizationId: "org-a", updatedAt: record.updatedAt, removedAt: null },
                // Permissions an owner accepted since, such as Deployments, take effect.
                data: expect.objectContaining({ permissions: remote.permissions }),
            }),
        );
    });
    it("repairs a missed uninstall webhook when GitHub returns 404", async () => {
        vi.mocked(githubAppAdapter.getInstallation).mockRejectedValue(new GitHubRequestError(404));
        expect(await service.refresh("org-a")).toEqual([
            expect.objectContaining({ connectionStatus: "removed", removedAt: expect.any(Date) }),
        ]);
        expect(db.updateMany).toHaveBeenCalledWith({
            where: { id: "local", removedAt: null },
            data: { removedAt: expect.any(Date) },
        });
        expect(db.deleteMany).not.toHaveBeenCalled();
        expect(liveChanges.publish).toHaveBeenCalledWith({ topic: "organization", id: "org-a", kind: "connections" });
    });
    it.each([401, 403, 429, 500])("does not treat HTTP %s as uninstall", async (status) => {
        vi.mocked(githubAppAdapter.getInstallation).mockRejectedValue(new GitHubRequestError(status));
        expect((await service.refresh("org-a"))[0].connectionStatus).toBe("unverified");
        expect(db.updateMany).not.toHaveBeenCalled();
    });
    it("keeps a timed-out connection instead of deleting it", async () => {
        vi.mocked(githubAppAdapter.getInstallation).mockRejectedValue(new Error("timeout"));
        expect((await service.refresh("org-a"))[0].connectionStatus).toBe("unverified");
        expect(db.deleteMany).not.toHaveBeenCalled();
    });
    it("shows a suspension separately from an uninstall", async () => {
        vi.mocked(githubAppAdapter.getInstallation).mockResolvedValue({
            ...remote,
            suspended_at: "2026-09-12T00:00:00Z",
        });
        expect((await service.refresh("org-a"))[0].connectionStatus).toBe("suspended");
    });
    it("does not resurrect a removed installation", async () => {
        db.findMany.mockResolvedValue([{ ...record, removedAt: new Date() }]);
        expect((await service.refresh("org-a"))[0].connectionStatus).toBe("removed");
        expect(githubAppAdapter.getInstallation).not.toHaveBeenCalled();
    });
    it("does not report a stale API response as connected after a concurrent webhook", async () => {
        db.updateMany.mockResolvedValue({ count: 0 });
        expect((await service.refresh("org-a"))[0].connectionStatus).toBe("unverified");
    });
    it("does not expose an off-site provider management URL", async () => {
        vi.mocked(githubAppAdapter.getInstallation).mockResolvedValue({
            ...remote,
            html_url: "https://example.com/settings/installations/123",
        });
        expect((await service.refresh("org-a"))[0].managementUrl).toBeUndefined();
    });
    it("rejects removing another organization's connection", async () => {
        db.findFirst.mockResolvedValue(null);
        await expect(service.remove("org-b", "local")).rejects.toThrow("not found");
        expect(db.findFirst).toHaveBeenCalledWith(
            expect.objectContaining({ where: { id: "local", organizationId: "org-b" } }),
        );
        expect(db.deleteMany).not.toHaveBeenCalled();
    });
    it.each([
        { apps: 1, stacks: 0 },
        { apps: 0, stacks: 1 },
    ])("preserves referenced connections (%o)", async (_count) => {
        const referenced = { ...record, _count };
        db.findFirst.mockResolvedValue(referenced);
        await expect(service.remove("org-a", "local")).rejects.toThrow("Change the GitHub source");
        expect(db.deleteMany).not.toHaveBeenCalled();
    });
    it("removes only an unused organization-owned local connection", async () => {
        const unused = { ...record, _count: { apps: 0, stacks: 0 } };
        db.findFirst.mockResolvedValue(unused);
        await service.remove("org-a", "local");
        expect(db.deleteMany).toHaveBeenCalledWith({
            where: { id: "local", organizationId: "org-a", apps: { none: {} }, stacks: { none: {} } },
        });
        expect(githubAppAdapter.getInstallation).not.toHaveBeenCalled();
    });
});
