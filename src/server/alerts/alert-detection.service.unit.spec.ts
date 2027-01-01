const mocks = vi.hoisted(() => ({
    reconcile: vi.fn(),
    resolve: vi.fn(),
    volumeUsage: vi.fn(),
    securityFindings: vi.fn(),
    stuckBackups: vi.fn(),
    checkServers: vi.fn(),
    checkReplicas: vi.fn(),
}));

vi.mock("@/server/adapters/db.client", () => ({
    default: {
        client: {
            backupRun: { groupBy: vi.fn(), findMany: vi.fn() },
            backupPolicy: { findMany: vi.fn() },
            systemUpdateRun: { groupBy: vi.fn(), findMany: vi.fn() },
            maintenanceRun: { findMany: vi.fn() },
            appDomain: { findMany: vi.fn() },
            alert: { findMany: vi.fn() },
            organization: { findMany: vi.fn() },
            compute: { findMany: vi.fn(async () => []) },
            appVolume: { findMany: vi.fn() },
            computeNode: { findMany: vi.fn() },
            restoreRun: { findMany: vi.fn() },
        },
    },
}));
vi.mock("./alert.service", async (importOriginal) => ({
    ...(await importOriginal<typeof import("./alert.service")>()),
    default: { reconcile: mocks.reconcile, resolve: mocks.resolve },
}));
vi.mock("./runtime-alerts.service", () => ({
    default: { checkServers: mocks.checkServers, checkReplicas: mocks.checkReplicas },
}));
vi.mock("../backups/backup-run-reconciler.service", () => ({ default: { findStuckRuns: mocks.stuckBackups } }));
vi.mock("../metrics/usage-sampler.service", () => ({ default: { volumeUsed: async () => new Map() } }));
vi.mock("../runtime/volume.service", () => ({ default: { usageOfOrganization: mocks.volumeUsage } }));
vi.mock("../compute/server-security.service", () => ({
    default: { findingsForActiveServers: mocks.securityFindings },
}));
vi.mock("../domains/acme-delegation.service", () => ({
    default: { target: ({ label }: { label: string }) => `${label}.acme.fastploy.app` },
}));

import type { AlertKind } from "@prisma/client";
import dataAccess from "@/server/adapters/db.client";
import { SCHEDULE_HOLDS_DATA, STOPPED_DATABASE_SCHEDULE } from "../backups/backup-policy.utils";
import type { AlertInput } from "./alert.service";
import alertDetectionService from "./alert-detection.service";

const client = vi.mocked(dataAccess.client, true);
const now = Date.parse("2026-09-25T12:00:00Z");

function reconciled(kind: AlertKind) {
    const call = mocks.reconcile.mock.calls.findLast(([called]) => called === kind);
    return {
        problems: (call?.[1] ?? []) as AlertInput[],
        covers: call?.[2] as ((alert: object) => boolean) | undefined,
        quietly: call?.[3] as ((alert: object) => boolean) | undefined,
    };
}

beforeEach(() => {
    vi.clearAllMocks();
    mocks.reconcile.mockResolvedValue(undefined);
    mocks.securityFindings.mockResolvedValue([]);
    client.backupPolicy.findMany.mockResolvedValue([] as never);
    client.restoreRun.findMany.mockResolvedValue([] as never);
    mocks.stuckBackups.mockResolvedValue([]);
    mocks.checkServers.mockResolvedValue(undefined);
    mocks.checkReplicas.mockResolvedValue(undefined);
});

describe("Backup and Fastploy OS checks", () => {
    it("reports backup schedules whose latest finished Backup failed", async () => {
        const latest = new Date("2026-09-25T11:00:00Z");
        client.backupRun.groupBy.mockResolvedValue([
            { policyId: "policy-1", _max: { createdAt: latest } },
            { policyId: "policy-2", _max: { createdAt: null } },
        ] as never);
        client.backupRun.findMany.mockResolvedValue([
            {
                errorMessage: "Backup Job failed in the Compute.",
                policy: { id: "policy-1", name: "Nightly", organizationId: "org-1", computeId: "c-1", appId: "app-1" },
            },
            {
                errorMessage: null,
                policy: { id: "policy-3", name: "Hourly", organizationId: "org-1", computeId: "c-1" },
            },
        ] as never);
        // Failing, so also behind on Backups: the failure says why, once.
        client.backupPolicy.findMany.mockResolvedValue([
            {
                id: "policy-1",
                name: "Nightly",
                organizationId: "org-1",
                computeId: "c-1",
                schedule: "0 3 * * *",
                createdAt: new Date("2026-09-01T00:00:00Z"),
                runs: [],
            },
        ] as never);

        await alertDetectionService.checkBackups(new Date(now));
        expect(reconciled("BACKUP_OVERDUE").problems).toEqual([]);

        expect(client.backupRun.groupBy).toHaveBeenCalledWith({
            by: ["policyId"],
            where: { status: { in: ["COMPLETED", "FAILED"] }, policy: { deletedAt: null, enabled: true } },
            _max: { createdAt: true },
        });
        expect(client.backupRun.findMany).toHaveBeenCalledWith(
            expect.objectContaining({ where: { status: "FAILED", OR: [{ policyId: "policy-1", createdAt: latest }] } }),
        );
        expect(reconciled("BACKUP_FAILED").problems).toEqual([
            {
                organizationId: "org-1",
                kind: "BACKUP_FAILED",
                subjectId: "policy-1",
                subjectName: "Nightly",
                path: "/backups",
                detail: "The latest Backup failed. Backup Job failed in the Compute.",
                appId: "app-1",
                computeId: "c-1",
            },
            expect.objectContaining({ subjectId: "policy-3", detail: "The latest Backup failed." }),
        ]);
    });

    it("reports a schedule whose latest restore test failed, and a schedule whose Backups stopped", async () => {
        client.backupRun.groupBy.mockResolvedValue([] as never);
        const subject = { organizationId: "org-1", computeId: "c-1", createdAt: new Date("2026-09-01T00:00:00Z") };
        const tested = (
            id: string,
            status: string,
            errorMessage: string | null = null,
            errorCode = "VERIFICATION_FAILED",
        ) => ({
            policy: { ...subject, id, name: id },
            artifact: { verifications: [{ status, errorCode, errorMessage }] },
        });
        client.backupRun.findMany
            .mockResolvedValueOnce([] as never)
            .mockResolvedValueOnce([
                tested("untested", "FAILED", "No tables came back."),
                tested("no-room", "FAILED", "The Server ran out of disk space.", "DISK_FULL"),
                tested("smaller", "FAILED", "It has 19 tables.", "SHRANK_SINCE_PREVIOUS"),
                tested("fine", "COMPLETED"),
            ] as never);
        const run = (createdAt: string) => ({ createdAt: new Date(createdAt) });
        client.backupPolicy.findMany.mockResolvedValue([
            { ...subject, id: "untested", name: "Orders", schedule: "0 3 * * *", runs: [run("2026-09-25T03:00:00Z")] },
            { ...subject, id: "fine", name: "Users", schedule: "0 3 * * *", runs: [run("2026-09-25T03:00:00Z")] },
            { ...subject, id: "stopped", name: "Shop", schedule: "0 3 * * *", runs: [run("2026-09-24T03:00:00Z")] },
            { ...subject, id: "never", name: "New", schedule: "0 3 * * *", runs: [] },
            // Its database was added long ago and first ran just now: none was due since.
            {
                ...subject,
                id: "first-ran",
                name: "Staged",
                schedule: "0 3 * * *",
                runs: [],
                app: { deployments: [{ createdAt: new Date(now) }] },
            },
            // Still running: the stuck check judges it.
            { ...subject, id: "busy", name: "Busy", schedule: "0 3 * * *", runs: [], _count: { runs: 1 } },
        ] as never);

        await alertDetectionService.checkBackups(new Date(now));

        // One whose App never ran holds nothing to back up yet.
        expect(client.backupPolicy.findMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: {
                    deletedAt: null,
                    enabled: true,
                    ...SCHEDULE_HOLDS_DATA,
                    NOT: STOPPED_DATABASE_SCHEDULE,
                },
            }),
        );
        // A newer Backup still waiting for its restore test does not clear the failed test of an older one.
        expect(client.backupRun.findMany).toHaveBeenLastCalledWith(
            expect.objectContaining({
                where: {
                    status: "COMPLETED",
                    policy: { deletedAt: null, enabled: true, verificationMode: { not: "MANUAL" } },
                    artifact: { verifications: { some: { status: { in: ["COMPLETED", "FAILED"] } } } },
                },
                orderBy: { createdAt: "desc" },
                distinct: ["policyId"],
            }),
        );
        expect(reconciled("BACKUP_FAILED").problems).toEqual([
            expect.objectContaining({
                subjectId: "untested",
                detail: "The latest Backup failed its Test restore. No tables came back.",
            }),
            expect.objectContaining({
                subjectId: "no-room",
                detail: "The latest Backup could not be tested. The Server ran out of disk space.",
            }),
            expect.objectContaining({
                subjectId: "smaller",
                detail: "The latest Backup restores, but holds less than the one before. It has 19 tables.",
            }),
        ]);
        expect(reconciled("BACKUP_OVERDUE").problems).toEqual([
            {
                organizationId: "org-1",
                kind: "BACKUP_OVERDUE",
                subjectId: "stopped",
                subjectName: "Shop",
                path: "/backups",
                detail: "No Backup has run since the one due 25 Sep 2026, 03:00 UTC, and none failed, so Fastploy could not start them. Check that its Compute is connected on the Compute page.",
                computeId: "c-1",
            },
            expect.objectContaining({ subjectId: "never" }),
        ]);
    });

    it("runs every database check even when one of them fails", async () => {
        const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
        mocks.checkServers.mockRejectedValue(new Error("database down"));
        client.backupRun.groupBy.mockResolvedValue([] as never);
        client.backupRun.findMany.mockResolvedValue([] as never);
        client.appDomain.findMany.mockResolvedValue([] as never);
        client.systemUpdateRun.groupBy.mockResolvedValue([] as never);
        client.systemUpdateRun.findMany.mockResolvedValue([] as never);
        client.maintenanceRun.findMany.mockResolvedValue([] as never);

        await alertDetectionService.checkRecords();

        expect(error).toHaveBeenCalledWith("[Alerts] A check failed.", expect.any(Error));
        expect(mocks.reconcile.mock.calls.map(([kind]) => kind).sort()).toEqual(
            [
                "BACKUP_FAILED",
                "BACKUP_OVERDUE",
                "CERTIFICATE_FAILED",
                "CERTIFICATE_EXPIRING",
                "SERVER_SECURITY_UPDATES",
                "SERVER_PORT_EXPOSED",
                "SERVER_PORT_BLOCKED",
                "SERVER_OS_UNSUPPORTED",
                "SERVER_SECURITY_RISK",
                "SYSTEM_UPDATE_FAILED",
                "FASTPLOY_UPDATE_FAILED",
                "BACKUP_STUCK",
            ].sort(),
        );
        expect(mocks.checkServers).toHaveBeenCalledOnce();
        expect(mocks.checkReplicas).toHaveBeenCalledOnce();
        error.mockRestore();
    });
});

describe("Stuck run checks", () => {
    it("opens one Alert per Backup or restore still open long after it should have ended", async () => {
        const at = new Date(now);
        mocks.stuckBackups.mockResolvedValue([
            { id: "run-1", organizationId: "org-1", computeId: "c-1", policyId: "policy-1", status: "RUNNING" },
            { id: "run-2", organizationId: "org-1", computeId: "c-1", policyId: "policy-gone", status: "PENDING" },
        ]);
        client.backupPolicy.findMany.mockResolvedValue([{ id: "policy-1", name: "Nightly" }] as never);
        client.restoreRun.findMany.mockResolvedValue([
            { id: "restore-1", organizationId: "org-1", computeId: "c-2", targetApp: { name: "db" } },
        ] as never);

        await alertDetectionService.checkStuckRuns(at);

        expect(mocks.stuckBackups).toHaveBeenCalledWith(at);
        expect(client.restoreRun.findMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: {
                    OR: [
                        { status: { in: ["PREPARING", "PENDING"] }, updatedAt: { lt: new Date(now - 25 * 60_000) } },
                        {
                            status: { in: ["RUNNING", "FINALIZING", "CANCELLING"] },
                            createdAt: { lt: new Date(now - 86_400_000 - 30 * 60_000) },
                        },
                    ],
                },
            }),
        );
        const { problems } = reconciled("BACKUP_STUCK");
        expect(problems.map(({ subjectId, subjectName, computeId }) => [subjectId, subjectName, computeId])).toEqual([
            ["run-1", "Nightly", "c-1"],
            ["run-2", "Backup", "c-1"],
            ["restore-1", "Restore of db", "c-2"],
        ]);
        expect(problems[0].detail).toMatch(/^A Backup is still running long after/);
        expect(problems[1].detail).toMatch(/^A Backup is still waiting to start/);
        expect(problems[2]).toMatchObject({ kind: "BACKUP_STUCK", path: "/backups", organizationId: "org-1" });
    });
});

describe("Certificate checks", () => {
    const app = {
        id: "app-1",
        environmentId: "env-1",
        project: { organizationId: "org-1" },
        environment: { computeId: "c-1" },
    };

    it("opens one Alert per certificate that failed or expires within 14 days", async () => {
        const domain = { id: "domain-1", name: "example.com", acmeDelegation: { label: "l1" } };
        const missingRecord = "No TXT record found at _acme-challenge.example.com";
        client.appDomain.findMany.mockResolvedValue([
            {
                hostname: "shop.example.com",
                domain,
                certificateFailedAt: new Date(now),
                certificateExpiresAt: null,
                certificateError: missingRecord,
                app,
            },
            {
                hostname: "api.example.com",
                domain,
                certificateFailedAt: new Date(now),
                certificateExpiresAt: null,
                certificateError: missingRecord,
                app,
            },
            {
                hostname: "web.acme.fastploy.app",
                domain: null,
                certificateFailedAt: null,
                certificateExpiresAt: new Date("2026-10-01T00:00:00Z"),
                certificateError: null,
                app,
            },
            {
                hostname: "a.b.example.com",
                domain: { ...domain, acmeDelegation: null },
                certificateFailedAt: new Date(now),
                certificateExpiresAt: new Date("2026-12-01T00:00:00Z"),
                certificateError: null,
                app,
            },
        ] as never);

        await alertDetectionService.checkCertificates(now);

        expect(client.appDomain.findMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: {
                    OR: [
                        { certificateFailedAt: { not: null } },
                        { certificateExpiresAt: { lt: new Date("2026-10-09T12:00:00Z") } },
                    ],
                },
            }),
        );
        const failed = reconciled("CERTIFICATE_FAILED").problems;
        expect(failed.map(({ subjectId, subjectName }) => [subjectId, subjectName])).toEqual([
            ["c-1/example.com", "example.com"],
            ["c-1/example.com", "example.com"],
            ["c-1/a.b.example.com", "a.b.example.com"],
        ]);
        // Several Apps can share the certificate; its Domains entry lists them all.
        expect(failed[0]).toMatchObject({
            path: "/domains?domain=domain-1",
            computeId: "c-1",
            detail: `The _acme-challenge record for example.com doesn't point to Fastploy. Add CNAME _acme-challenge.example.com → l1.acme.fastploy.app (shown on Domains).\nLet's Encrypt: ${missingRecord}`,
        });
        expect(failed[0]).not.toHaveProperty("appId");
        expect(failed[2].detail).toBe("Couldn't get the HTTPS certificate for a.b.example.com. Fastploy is retrying.");
        expect(reconciled("CERTIFICATE_EXPIRING").problems).toEqual([
            {
                organizationId: "org-1",
                kind: "CERTIFICATE_EXPIRING",
                // Every generated domain of a Compute shares the Compute's wildcard certificate.
                subjectId: "c-1/compute",
                subjectName: "*.acme.fastploy.app",
                path: "/domains?domain=acme.fastploy.app",
                detail: "The HTTPS certificate for *.acme.fastploy.app expires on 1 Oct 2026 and hasn't renewed. Fastploy is retrying. You have nothing to change.",
                computeId: "c-1",
            },
        ]);
    });
});

describe("Volume checks", () => {
    const usage = (volumeId: string, usedBytes: number, overrides: Record<string, unknown> = {}) => ({
        computeId: "c-1",
        computeName: "Production",
        projectId: "p-1",
        projectName: "Shop",
        environmentId: "env-1",
        environmentName: "production",
        appName: "db",
        appId: "app-1",
        volumeId,
        mountPath: `/data/${volumeId}`,
        usedBytes,
        capacityBytes: 100,
        maxBytes: 100,
        isBaseVolume: true,
        ...overrides,
    });

    it("reports base Volumes above 85% and resolves only where it could measure", async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        client.organization.findMany.mockResolvedValue([{ id: "org-1" }, { id: "org-2" }] as never);
        mocks.volumeUsage.mockImplementation(async (organizationId: string) => {
            if (organizationId === "org-2") throw new Error("database down");
            return [
                usage("full", 86),
                usage("kept-small", 90, { maxBytes: 1000 }),
                usage("fine", 85),
                usage("shared", 99, { isBaseVolume: false }),
                usage("unknown", 99, { capacityBytes: 0 }),
            ];
        });
        client.alert.findMany.mockResolvedValue([
            { subjectId: "gone", openedAt: new Date(now) },
            { subjectId: "elsewhere", openedAt: new Date(now) },
        ] as never);
        // The Volumes that still exist; no Server keeps an unknown image.
        client.appVolume.findMany.mockResolvedValueOnce([{ id: "elsewhere" }] as never);
        client.computeNode.findMany.mockResolvedValue([] as never);

        await alertDetectionService.checkVolumes();

        expect(client.appVolume.findMany).toHaveBeenCalledWith({
            where: { id: { in: ["gone", "elsewhere"] } },
            select: { id: true },
        });
        const { problems, covers } = reconciled("VOLUME_FULL");
        expect(problems).toEqual([
            {
                organizationId: "org-1",
                kind: "VOLUME_FULL",
                subjectId: "full",
                subjectName: "/data/full of db (Shop · Production)",
                path: "/p-1/env-1/app-1/storage",
                detail: "86% of its 100 B is used, and it is at its largest size. Raise that on the App's Storage tab, or free up space, before writes fail.",
                appId: "app-1",
                computeId: "c-1",
            },
            expect.objectContaining({
                subjectId: "kept-small",
                detail: "90% of its 100 B is used, and its Server has no room to let it grow. Move it to another Server, or delete Volumes there, before writes fail.",
            }),
        ]);
        expect(covers?.({ subjectId: "old", computeId: "c-1" })).toBe(true);
        expect(covers?.({ subjectId: "gone", computeId: "c-2" })).toBe(true);
        expect(covers?.({ subjectId: "elsewhere", computeId: "c-2" })).toBe(false);
        expect(covers?.({ subjectId: "elsewhere", computeId: null })).toBe(false);
        expect(warn).toHaveBeenCalledWith(
            "[Alerts] Could not measure the Volumes of Organization org-2.",
            expect.any(Error),
        );
        warn.mockRestore();
    });

    const storageServer = (id: string, orphans: string[]) => ({
        id,
        name: id,
        computeId: "c-1",
        compute: { name: "Production", organizationId: "org-1" },
        storageReport: {
            collectedAt: "2026-12-07T10:00:00Z",
            filesystem: null,
            error: null,
            volumes: [],
            orphans: orphans.map((orphan) => ({
                id: orphan,
                sizeBytes: 1024 ** 3,
                allocatedBytes: 0,
                quarantinedAt: "2026-12-07T09:00:00Z",
            })),
        },
    });

    it("says a Volume is at risk on each Server that keeps images Fastploy did not know, and nowhere else", async () => {
        client.computeNode.findMany.mockResolvedValue([
            storageServer("s-1", ["old-1", "old-2"]),
            storageServer("s-2", []),
        ] as never);

        await alertDetectionService.checkVolumeHealth();

        expect(reconciled("VOLUME_UNHEALTHY").problems).toEqual([
            {
                organizationId: "org-1",
                kind: "VOLUME_UNHEALTHY",
                subjectId: "s-1",
                subjectName: "Server s-1 on Compute Production",
                path: "/compute/c-1?server=s-1",
                detail: "This Server keeps 2 Volume images Fastploy does not know (old-1, old-2), 2 GB in all. Fastploy never deletes them: they may hold data from before the control plane was restored. Download what you need over SSH from /var/lib/fastploy/volumes/orphan, then remove them there to free the room.",
                computeId: "c-1",
            },
        ]);
    });

    it("says a Server is low on Volume space while less than a quarter of its volume filesystem is free", async () => {
        const filesystem = (freeBytes: number) => ({
            kind: "loop",
            device: "/dev/loop3",
            sizeBytes: 100 * 1024 ** 3,
            usedBytes: 100 * 1024 ** 3 - freeBytes,
            freeBytes,
            reflink: true,
            directIo: true,
        });
        const withFilesystem = (id: string, freeBytes: number) => {
            const server = storageServer(id, []);
            return { ...server, storageReport: { ...server.storageReport, filesystem: filesystem(freeBytes) } };
        };
        client.computeNode.findMany.mockResolvedValue([
            withFilesystem("s-1", 8 * 1024 ** 3),
            withFilesystem("s-2", 25 * 1024 ** 3),
            storageServer("s-3", []),
        ] as never);

        await alertDetectionService.checkVolumeHealth();

        expect(reconciled("SERVER_VOLUME_SPACE_LOW").problems).toEqual([
            {
                organizationId: "org-1",
                kind: "SERVER_VOLUME_SPACE_LOW",
                subjectId: "s-1",
                subjectName: "Server s-1 on Compute Production",
                path: "/compute/c-1?server=s-1",
                detail: "8% of this Server's Volume space is free (8 GB of 100 GB). Below 20%, Volume Backups and restore points of its Volumes cannot be taken; below 10%, no new database or Volume is placed there, and Fastploy deletes its restore points, oldest first. Move a database or Volume to another Server, add a Server, or delete Volumes and restore points it no longer needs.",
                computeId: "c-1",
            },
        ]);
    });
});

describe("Server security checks", () => {
    const finding = (id: string, severity: "critical" | "high" | "medium" | "low") => ({
        id,
        severity,
        title: `Title ${id}`,
        detail: "",
        remedy: `Fix ${id}.`,
    });
    const server = (id: string, findings: ReturnType<typeof finding>[]) => ({
        id,
        name: id,
        computeId: "compute-1",
        computeName: "Production",
        organizationId: "org-1",
        findings,
    });

    it("opens one Alert per Server for each kind of finding worth an email, and resolves the rest", async () => {
        mocks.securityFindings.mockResolvedValue([
            server("node-1", [
                finding("security-updates", "high"),
                finding("exposed-port:tcp:111", "high"),
                finding("exposed-port:tcp:5432", "high"),
                finding("os-unsupported", "critical"),
                finding("empty-passwords", "critical"),
                finding("extra-root-accounts", "critical"),
                finding("exposed-port:udp:111", "medium"),
            ]),
            server("node-2", [
                finding("security-updates", "medium"),
                finding("os-support-ending", "medium"),
                finding("ssh-password-login", "high"),
            ]),
            server("node-3", [finding("os-support-ending", "high"), finding("blocked-port:tcp:443", "medium")]),
        ]);

        await alertDetectionService.checkServerSecurity(new Date(now));

        expect(mocks.securityFindings).toHaveBeenCalledWith(new Date(now));
        const subjects = (kind: AlertKind) => reconciled(kind).problems.map(({ subjectId }) => subjectId);
        expect(subjects("SERVER_SECURITY_UPDATES")).toEqual(["node-1"]);
        expect(subjects("SERVER_PORT_EXPOSED")).toEqual(["node-1"]);
        expect(subjects("SERVER_OS_UNSUPPORTED")).toEqual(["node-1", "node-3"]);
        expect(subjects("SERVER_SECURITY_RISK")).toEqual(["node-1"]);
        // A port Fastploy opens that the hosting provider blocks; it resolves once the scan reaches it again.
        expect(subjects("SERVER_PORT_BLOCKED")).toEqual(["node-3"]);
        expect(reconciled("SERVER_PORT_BLOCKED").problems[0].detail).toBe(
            "Title blocked-port:tcp:443. Fix blocked-port:tcp:443.",
        );
        expect(reconciled("SERVER_PORT_EXPOSED").problems[0]).toEqual({
            organizationId: "org-1",
            kind: "SERVER_PORT_EXPOSED",
            subjectId: "node-1",
            subjectName: "Server node-1 on Compute Production",
            path: "/compute/compute-1?server=node-1",
            detail: "Title exposed-port:tcp:111. Fix exposed-port:tcp:111. Title exposed-port:tcp:5432. Fix exposed-port:tcp:5432.",
            computeId: "compute-1",
        });
        expect(reconciled("SERVER_SECURITY_RISK").problems[0].detail).toBe(
            "Title empty-passwords. Fix empty-passwords. Title extra-root-accounts. Fix extra-root-accounts.",
        );
    });

    it("spells out two findings and counts the rest", async () => {
        mocks.securityFindings.mockResolvedValue([
            server(
                "node-1",
                ["a", "b", "c", "d"].map((id) => finding(`exposed-port:tcp:${id}`, "high")),
            ),
        ]);
        await alertDetectionService.checkServerSecurity(new Date(now));
        expect(reconciled("SERVER_PORT_EXPOSED").problems[0].detail).toBe(
            "Title exposed-port:tcp:a. Fix exposed-port:tcp:a. Title exposed-port:tcp:b. Fix exposed-port:tcp:b. And 2 more on the Security tab.",
        );
    });

    it("keeps the Alerts of a Server whose report can't be read", async () => {
        mocks.securityFindings.mockResolvedValue([{ ...server("node-1", []), findings: null }, server("node-2", [])]);
        await alertDetectionService.checkServerSecurity(new Date(now));
        const { problems, covers } = reconciled("SERVER_SECURITY_RISK");
        expect(problems).toEqual([]);
        expect(covers?.({ subjectId: "node-1" })).toBe(false);
        expect(covers?.({ subjectId: "node-2" })).toBe(true);
    });

    it("resolves every security Alert when no Server has such a finding", async () => {
        await alertDetectionService.checkServerSecurity(new Date(now));
        for (const kind of [
            "SERVER_SECURITY_UPDATES",
            "SERVER_PORT_EXPOSED",
            "SERVER_OS_UNSUPPORTED",
            "SERVER_SECURITY_RISK",
        ] as const) {
            expect(reconciled(kind).problems).toEqual([]);
        }
    });
});

describe("System update checks", () => {
    it("opens an Alert for a Compute whose latest finished run failed", async () => {
        const createdAt = new Date(now);
        client.systemUpdateRun.groupBy.mockResolvedValue([
            { computeId: "compute-1", _max: { createdAt } },
            { computeId: "compute-2", _max: { createdAt: null } },
        ] as never);
        client.systemUpdateRun.findMany.mockResolvedValue([
            {
                computeId: "compute-1",
                lastError: "test-bed-2: exit status 100",
                compute: { name: "Production", organizationId: "org-1" },
            },
            { computeId: "compute-3", lastError: null, compute: { name: "Staging", organizationId: "org-1" } },
        ] as never);

        await alertDetectionService.checkSystemUpdates();

        expect(client.systemUpdateRun.findMany).toHaveBeenCalledWith(
            expect.objectContaining({ where: { state: "FAILED", OR: [{ computeId: "compute-1", createdAt }] } }),
        );
        expect(reconciled("SYSTEM_UPDATE_FAILED").problems).toEqual([
            {
                organizationId: "org-1",
                kind: "SYSTEM_UPDATE_FAILED",
                subjectId: "compute-1",
                subjectName: "Compute Production",
                path: "/compute/compute-1",
                // The raw error follows on its own line, for "Technical details".
                detail: "A system update step failed. Fix the cause, then start the update again.\ntest-bed-2: exit status 100",
                computeId: "compute-1",
            },
            expect.objectContaining({
                subjectId: "compute-3",
                detail: "A system update step failed. Fix the cause, then start the update again.",
            }),
        ]);
    });
});
