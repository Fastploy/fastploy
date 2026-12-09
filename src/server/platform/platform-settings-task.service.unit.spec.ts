const mocks = vi.hoisted(() => ({
    spend: vi.fn(),
    organization: vi.fn(),
    audit: vi.fn(),
    deleteTempFiles: vi.fn(),
    purge: vi.fn(),
    computes: vi.fn(),
    save: vi.fn(),
}));
vi.mock("@/server/adapters/db.client", () => ({
    default: { client: { organization: { findUnique: mocks.organization } } },
}));
vi.mock("@/server/platform/platform-audit.service", () => ({ default: { record: mocks.audit } }));
vi.mock("@/server/platform/maintenance-tasks.service", () => ({
    default: { deleteTempFiles: mocks.deleteTempFiles },
}));
vi.mock("@/server/builds/registry.service", () => ({ default: { purgeRegistryImages: mocks.purge } }));
vi.mock("@/server/compute/compute.service", () => ({ default: { getAllForOrganization: mocks.computes } }));
vi.mock("@/server/platform/param.service", () => ({
    default: { save: mocks.save },
    ParamService: { API_OPEN_API_SPEC_ENABLED: "openApiEnabled" },
}));
vi.mock("@/server/apps/app-logs.service", () => ({ default: {} }));
vi.mock("@/server/builds/build.service", () => ({ default: {} }));
vi.mock("@/server/compute/compute-setting.service", () => ({ default: {} }));

import type { PlatformSession } from "@/shared/model/platform-session.model";
import platformSettingsTaskService from "./platform-settings-task.service";

const session = { userId: "operator", role: "platform_owner", twoFactorEnabled: true } as PlatformSession;
const confirmation = { request: { ipAddress: "192.0.2.1" }, spend: mocks.spend };
const reason = "Disk almost full";

beforeEach(() => {
    vi.resetAllMocks();
    mocks.organization.mockResolvedValue({ id: "selected-org" });
    mocks.computes.mockResolvedValue([{ id: "compute-1" }, { id: "compute-2" }]);
    mocks.purge.mockResolvedValue(1024 * 1024);
});

it("runs an Organization's task only after its confirmation is spent, and audits it with its Organization", async () => {
    expect(
        await platformSettingsTaskService.runTask(session, confirmation, "purgeRegistryImages", {
            organizationId: "selected-org",
            reason,
        }),
    ).toBe("2 MB of images deleted");
    expect(mocks.organization).toHaveBeenCalledWith({ where: { id: "selected-org" }, select: { id: true } });
    expect(mocks.spend.mock.invocationCallOrder[0]).toBeLessThan(mocks.purge.mock.invocationCallOrder[0] ?? 0);
    expect(mocks.audit).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ action: "platform.settings.purgeRegistryImages.requested" }),
    );
    expect(mocks.audit).toHaveBeenLastCalledWith(
        expect.objectContaining({
            action: "platform.settings.purgeRegistryImages",
            organizationId: "selected-org",
            reason,
            ipAddress: "192.0.2.1",
        }),
    );
});

it("refuses an Organization's task without an Organization, or one that is gone, before spending anything", async () => {
    await expect(
        platformSettingsTaskService.runTask(session, confirmation, "purgeRegistryImages", { reason }),
    ).rejects.toThrow("Choose an Organization.");
    mocks.organization.mockResolvedValueOnce(null);
    await expect(
        platformSettingsTaskService.runTask(session, confirmation, "purgeRegistryImages", {
            organizationId: "missing",
            reason,
        }),
    ).rejects.toThrow("Organization not found");
    expect(mocks.spend).not.toHaveBeenCalled();
    expect(mocks.purge).not.toHaveBeenCalled();
});

it("runs a platform-wide task without an Organization, even when one is sent", async () => {
    expect(
        await platformSettingsTaskService.runTask(session, confirmation, "cleanupOldTmpFiles", {
            organizationId: "selected-org",
            reason,
        }),
    ).toBe("Temporary files cleaned");
    expect(mocks.organization).not.toHaveBeenCalled();
    expect(mocks.audit).toHaveBeenLastCalledWith(expect.objectContaining({ organizationId: undefined }));
});

it("runs nothing when the confirmation cannot be spent", async () => {
    mocks.spend.mockRejectedValueOnce(new Error("Your verification expired. Verify again."));
    await expect(
        platformSettingsTaskService.runTask(session, confirmation, "cleanupOldTmpFiles", { reason }),
    ).rejects.toThrow("expired");
    expect(mocks.deleteTempFiles).not.toHaveBeenCalled();
});

it("records a failed task without copying its error into the audit log", async () => {
    mocks.deleteTempFiles.mockRejectedValueOnce(new Error("credential-value"));
    await expect(
        platformSettingsTaskService.runTask(session, confirmation, "cleanupOldTmpFiles", { reason }),
    ).rejects.toThrow();
    expect(mocks.audit).toHaveBeenLastCalledWith(expect.objectContaining({ outcome: "FAILURE" }));
    expect(JSON.stringify(mocks.audit.mock.calls)).not.toContain("credential-value");
});

it("publishes the OpenAPI description once confirmed", async () => {
    expect(await platformSettingsTaskService.setOpenApiSpecEnabled(session, confirmation, true, reason)).toBe(
        "OpenAPI routes on",
    );
    expect(mocks.spend).toHaveBeenCalledOnce();
    expect(mocks.save).toHaveBeenCalledWith({ name: "openApiEnabled", value: "true" });
});
