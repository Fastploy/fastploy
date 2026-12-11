import { ServiceException } from "@/shared/model/service.exception.model";

const mocks = vi.hoisted(() => ({
    identity: vi.fn(),
    appAccess: vi.fn(),
    list: vi.fn(),
    get: vi.fn(),
    start: vi.fn(),
    backups: vi.fn(),
    restoreSource: vi.fn(),
    getRestore: vi.fn(),
    restore: vi.fn(),
    audit: vi.fn(),
}));
vi.mock("@/server/utils/requester-identity.utils", () => ({ getIdentityFromApiKeyHeader: mocks.identity }));
vi.mock("@/api/v1/app/app-access", () => ({ requireApiAppAccess: mocks.appAccess }));
vi.mock("@/server/backups/backup-catalog.service", () => ({
    appBackupsService: {
        list: mocks.list,
        get: mocks.get,
        restoreSource: mocks.restoreSource,
        getRestore: mocks.getRestore,
    },
}));
vi.mock("@/server/backups/database-restore.service", () => ({ default: { start: mocks.restore } }));
vi.mock("@/server/platform/platform-audit.service", () => ({ default: { record: mocks.audit } }));
vi.mock("@/server/backups/backup-execution.service", () => ({ default: { startManualForApp: mocks.start } }));
vi.mock("@/shared/utils/role.utils", () => ({ UserGroupUtils: { sessionHasAccessToBackups: mocks.backups } }));
vi.mock("@/server/platform/param.service", () => ({
    default: { getBoolean: vi.fn() },
    ParamService: { API_OPEN_API_SPEC_ENABLED: "apiOpenApiSpecEnabled" },
}));

import { handleApiV1Request as handle } from "../../api-index";
import { withApiKey } from "../../api-test.utils";

const handleApiV1Request = (request: Request) => handle(withApiKey(request));

const call = (method: string, path: string, body?: unknown) =>
    handleApiV1Request(
        new Request(`http://localhost/api/v1${path}`, {
            method,
            ...(body !== undefined && {
                body: JSON.stringify(body),
                headers: { "content-type": "application/json" },
            }),
        }),
    );
const identity = {
    type: "apiKey",
    session: { organizationId: "org-1", userId: "user-1", email: "a@example.com", organizationRole: "member" },
};
const backup = {
    id: "0f4f7a5e-7c1b-4e59-9d4a-3a3b0b1f2c11",
    schedule: "db backups",
    status: "COMPLETED",
    trigger: "MANUAL",
    createdAt: new Date("2026-09-27T10:00:00Z"),
    finishedAt: null,
    sizeBytes: 1024,
    verified: true,
    error: null,
};

beforeEach(() => {
    vi.clearAllMocks();
    mocks.identity.mockResolvedValue(identity);
    mocks.backups.mockReturnValue(true);
    mocks.appAccess.mockResolvedValue({ id: "app-db" });
});

it("lists a database's Backups, starts one with a deploy key, and follows it", async () => {
    mocks.list.mockResolvedValue({ schedules: [], backups: [backup] });
    const listed = await call("GET", "/apps/app-db/backups");
    expect(listed.status).toBe(200);
    expect((await listed.json()).backups[0]).toMatchObject({ id: backup.id, createdAt: "2026-09-27T10:00:00.000Z" });
    expect(mocks.appAccess).toHaveBeenCalledWith(identity, "app-db", "read");

    mocks.start.mockResolvedValue({ id: backup.id });
    await expect((await call("POST", "/apps/app-db/backups")).json()).resolves.toEqual({ backupId: backup.id });
    expect(mocks.appAccess).toHaveBeenLastCalledWith(identity, "app-db", "deploy");
    expect(mocks.start).toHaveBeenCalledWith("org-1", "app-db");

    mocks.get.mockResolvedValueOnce(backup).mockResolvedValueOnce(undefined);
    expect((await call("GET", `/apps/app-db/backups/${backup.id}`)).status).toBe(200);
    expect((await call("GET", `/apps/app-db/backups/${backup.id}`)).status).toBe(404);
});

it("refuses a member who may not see Backups", async () => {
    mocks.backups.mockReturnValue(false);
    const response = await call("GET", "/apps/app-db/backups");
    expect(response.status).toBe(403);
    expect(mocks.list).not.toHaveBeenCalled();
});

describe("restoring a database from one of its Backups", () => {
    const restoreId = "6d1c3b9e-2f4a-4c8e-9b7d-5a6e7f8091a2";

    it("needs a full-access key, starts the Restore into the same database, audits it, and reports its status", async () => {
        mocks.restoreSource.mockResolvedValue("artifact-1");
        mocks.restore.mockResolvedValue({ id: restoreId });
        const started = await call("POST", `/apps/app-db/backups/${backup.id}/restore`, {});
        await expect(started.json()).resolves.toEqual({ restoreId });
        expect(mocks.appAccess).toHaveBeenCalledWith(identity, "app-db", "write");
        expect(mocks.restoreSource).toHaveBeenCalledWith("org-1", "app-db", backup.id);
        expect(mocks.restore).toHaveBeenCalledWith("org-1", "artifact-1", "app-db", { mode: "RECOVERY_POINT" });
        expect(mocks.audit).toHaveBeenCalledWith(
            expect.objectContaining({ action: "backup.restore.start.requested", targetId: "app-db" }),
        );
        expect(mocks.audit).toHaveBeenLastCalledWith(
            expect.objectContaining({
                action: "backup.restore.start",
                metadata: { artifactId: "artifact-1", mode: "RECOVERY_POINT", restoreId },
            }),
        );

        mocks.getRestore.mockResolvedValueOnce({
            id: restoreId,
            backupId: backup.id,
            status: "RUNNING",
            safetyBackupId: null,
            createdAt: new Date("2026-10-06T10:00:00Z"),
            finishedAt: null,
            recoveredAt: null,
            completeUntil: null,
            recoveredLsn: null,
            recoveredTo: null,
            error: null,
        });
        const status = await call("GET", `/apps/app-db/restores/${restoreId}`);
        await expect(status.json()).resolves.toMatchObject({
            status: "RUNNING",
            createdAt: "2026-10-06T10:00:00.000Z",
        });
        expect(mocks.appAccess).toHaveBeenLastCalledWith(identity, "app-db", "read");
        expect(mocks.getRestore).toHaveBeenCalledWith("org-1", "app-db", restoreId);
        expect((await call("GET", `/apps/app-db/restores/${restoreId}`)).status).toBe(404);
    });

    it("restores a Continuous PostgreSQL Backup to its latest data or to a time", async () => {
        mocks.restoreSource.mockResolvedValue("artifact-1");
        mocks.restore.mockResolvedValue({ id: restoreId });
        const path = `/apps/app-db/backups/${backup.id}/restore`;
        expect((await call("POST", path, { to: "latest" })).status).toBe(200);
        expect(mocks.restore).toHaveBeenLastCalledWith("org-1", "artifact-1", "app-db", { mode: "LATEST" });
        expect((await call("POST", path, { to: "2026-12-08T09:30:00Z" })).status).toBe(200);
        expect(mocks.restore).toHaveBeenLastCalledWith("org-1", "artifact-1", "app-db", {
            mode: "POINT_IN_TIME",
            targetTime: new Date("2026-12-08T09:30:00Z"),
        });
        expect(mocks.audit).toHaveBeenLastCalledWith(
            expect.objectContaining({
                metadata: {
                    artifactId: "artifact-1",
                    mode: "POINT_IN_TIME",
                    targetTime: "2026-12-08T09:30:00Z",
                    restoreId,
                },
            }),
        );
        expect((await call("POST", path, { to: "yesterday" })).status).toBe(422);
        expect(mocks.restore).toHaveBeenCalledTimes(2);
    });

    it("answers 404 for a Backup of another database, and 400 with the reason when the Restore is refused", async () => {
        mocks.restoreSource.mockResolvedValueOnce(undefined);
        expect((await call("POST", `/apps/app-db/backups/${backup.id}/restore`, {})).status).toBe(404);
        expect(mocks.restore).not.toHaveBeenCalled();

        mocks.restoreSource.mockResolvedValue("artifact-1");
        mocks.restore.mockRejectedValue(new ServiceException("A Restore is already running for this Database."));
        const refused = await call("POST", `/apps/app-db/backups/${backup.id}/restore`, {});
        expect(refused.status).toBe(400);
        await expect(refused.json()).resolves.toMatchObject({
            detail: "A Restore is already running for this Database.",
        });
        expect(mocks.audit).toHaveBeenLastCalledWith(
            expect.objectContaining({ outcome: "FAILURE", reason: "A Restore is already running for this Database." }),
        );
    });
});
