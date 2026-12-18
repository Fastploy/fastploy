const mocks = vi.hoisted(() => ({ emailEnabled: vi.fn(() => true) }));

vi.mock("@/server/adapters/db.client", () => {
    const client = {
        alert: { createMany: vi.fn(), findUnique: vi.fn(), updateMany: vi.fn(), findMany: vi.fn(), count: vi.fn() },
        alertDelivery: { createMany: vi.fn() },
        organization: { findUniqueOrThrow: vi.fn(), update: vi.fn() },
        member: { findUniqueOrThrow: vi.fn(), update: vi.fn() },
        app: { findUnique: vi.fn() },
        $transaction: vi.fn(),
    };
    client.$transaction.mockImplementation(async (work: unknown) =>
        typeof work === "function" ? work(client) : Promise.all(work as Promise<unknown>[]),
    );
    return { default: { client } };
});
vi.mock("@/server/config/platform-config", () => ({ isEmailDeliveryEnabled: mocks.emailEnabled }));

import dataAccess from "@/server/adapters/db.client";
import { liveChangeSignal } from "@/server/signals/live-change.signal";
import type { UserSession } from "@/shared/model/sim-session.model";
import alertService, { type AlertInput, visibleAlertsWhere } from "./alert.service";

const client = vi.mocked(dataAccess.client, true);

const OWNER: UserSession = {
    userId: "user-1",
    email: "owner@example.com",
    organizationId: "org-1",
    organizationRole: "owner",
};

/** A member whose group reads Project 1, with App `app-1`, and has access to Backups or not. */
function memberWith({ canAccessBackups }: { canAccessBackups: boolean }): UserSession {
    const now = new Date();
    return {
        ...OWNER,
        organizationRole: "member",
        userGroup: {
            id: "group-1",
            name: "Readers",
            createdAt: now,
            updatedAt: now,
            canAccessBackups,
            everyProject: false,
            organizationId: "org-1",
            roleProjectPermissions: [
                {
                    projectId: "project-1",
                    project: { apps: [{ id: "app-1", name: "web" }] },
                    createApps: false,
                    deleteApps: false,
                    writeApps: false,
                    readApps: true,
                    roleAppPermissions: [],
                },
            ],
        },
    };
}

const problem = (subjectId: string, overrides: Partial<AlertInput> = {}): AlertInput => ({
    organizationId: "org-1",
    kind: "SERVER_OFFLINE",
    subjectId,
    subjectName: `Server ${subjectId}`,
    path: `/compute/compute-1`,
    detail: "Fastploy has not heard from this Server.",
    computeId: "compute-1",
    ...overrides,
});

function organization(overrides: Record<string, unknown> = {}) {
    return {
        alertEmails: true,
        notificationWebhooks: [{ id: "hook-1" }, { id: "hook-2" }],
        members: [{ userId: "owner-1" }, { userId: "admin-1" }],
        ...overrides,
    };
}

const queued = () =>
    client.alertDelivery.createMany.mock.calls.map(([args]) => args?.data as { recipient: string }[] | undefined);

describe("Alert opening and resolving", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.emailEnabled.mockReturnValue(true);
        client.alert.createMany.mockResolvedValue({ count: 1 });
        client.alert.updateMany.mockResolvedValue({ count: 1 });
        client.organization.findUniqueOrThrow.mockResolvedValue(organization() as never);
    });

    it("opens one Alert per subject and kind and queues a delivery for each owner, admin and webhook", async () => {
        await alertService.open(problem("node-1", { detail: "x".repeat(600) }));

        const [[{ data, skipDuplicates }]] = client.alert.createMany.mock.calls as unknown as [
            [{ data: Record<string, unknown>[]; skipDuplicates: boolean }],
        ];
        expect(skipDuplicates).toBe(true);
        expect(data[0]).toMatchObject({ openKey: "SERVER_OFFLINE:node-1", organizationId: "org-1" });
        expect(String(data[0].detail)).toHaveLength(500);
        expect(queued()).toEqual([
            [
                { alertId: data[0].id, event: "OPENED", recipient: "owner-1" },
                { alertId: data[0].id, event: "OPENED", recipient: "admin-1" },
                { alertId: data[0].id, event: "OPENED", recipient: "webhook:hook-1" },
                { alertId: data[0].id, event: "OPENED", recipient: "webhook:hook-2" },
            ],
        ]);
        const [[{ select }]] = client.organization.findUniqueOrThrow.mock.calls as unknown as [
            [{ select: { members: { where: unknown }; notificationWebhooks: unknown } }],
        ];
        expect(select.notificationWebhooks).toEqual({ where: { events: { has: "alerts" } }, select: { id: true } });
        expect(select.members.where).toEqual({
            alertEmails: true,
            role: { in: ["owner", "admin"] },
            user: { emailVerified: true, banned: false, deletedAt: null },
        });
    });

    it("notifies nobody when the subject already has that Alert open, and updates its detail, name and link", async () => {
        client.alert.createMany.mockResolvedValue({ count: 0 });
        await alertService.open(
            problem("node-1", { detail: "Now worse.", subjectName: "Server edge-2 on Compute edge-1" }),
        );
        expect(client.organization.findUniqueOrThrow).not.toHaveBeenCalled();
        expect(client.alertDelivery.createMany).not.toHaveBeenCalled();
        expect(client.alert.updateMany).toHaveBeenCalledWith({
            where: { openKey: "SERVER_OFFLINE:node-1" },
            data: {
                detail: "Now worse.",
                subjectName: "Server edge-2 on Compute edge-1",
                path: "/compute/compute-1",
            },
        });
    });

    it("renames an open Alert whose subject was renamed, though its problem is the same", async () => {
        client.alert.findMany.mockResolvedValue([
            {
                subjectId: "node-1",
                computeId: "compute-1",
                detail: problem("node-1").detail,
                subjectName: "node-1 (Production)",
                path: problem("node-1").path,
            },
        ] as never);
        client.alert.createMany.mockResolvedValue({ count: 0 });
        await alertService.reconcile("SERVER_OFFLINE", [problem("node-1")]);
        expect(client.alert.updateMany).toHaveBeenCalledWith({
            where: { openKey: "SERVER_OFFLINE:node-1" },
            data: { detail: problem("node-1").detail, subjectName: "Server node-1", path: "/compute/compute-1" },
        });
    });

    it("moves an open Alert's link to where its subject now opens, though its problem and name are the same", async () => {
        const moved = problem("node-1", { path: "/compute/compute-1?server=node-1" });
        client.alert.findMany.mockResolvedValue([
            {
                subjectId: "node-1",
                computeId: "compute-1",
                detail: moved.detail,
                subjectName: moved.subjectName,
                path: "/compute/compute-1",
            },
        ] as never);
        client.alert.createMany.mockResolvedValue({ count: 0 });
        await alertService.reconcile("SERVER_OFFLINE", [moved]);
        expect(client.alert.updateMany).toHaveBeenCalledWith({
            where: { openKey: "SERVER_OFFLINE:node-1" },
            data: { detail: moved.detail, subjectName: "Server node-1", path: "/compute/compute-1?server=node-1" },
        });
        expect(client.alertDelivery.createMany).not.toHaveBeenCalled();
    });

    it("emails nobody when the Organization turned Alert emails off or the instance cannot send email", async () => {
        client.organization.findUniqueOrThrow.mockResolvedValueOnce(organization({ alertEmails: false }) as never);
        await alertService.open(problem("node-1"));
        mocks.emailEnabled.mockReturnValue(false);
        await alertService.open(problem("node-2"));
        client.organization.findUniqueOrThrow.mockResolvedValueOnce(
            organization({ notificationWebhooks: [] }) as never,
        );
        await alertService.open(problem("node-3"));
        expect(queued().map((deliveries) => deliveries?.map(({ recipient }) => recipient))).toEqual([
            ["webhook:hook-1", "webhook:hook-2"],
            ["webhook:hook-1", "webhook:hook-2"],
            [],
        ]);
    });

    it("tells the open pages of those who see an Alert that it opened or resolved", async () => {
        vi.mocked(liveChangeSignal.publish).mockClear();
        await alertService.open(problem("node-1"));
        client.alert.findUnique.mockResolvedValue({
            id: "alert-1",
            organizationId: "org-1",
            appId: "app-web",
        } as never);
        await alertService.resolve("SERVER_OFFLINE", "node-1");
        expect(vi.mocked(liveChangeSignal.publish).mock.calls.map(([change]) => change)).toEqual([
            { topic: "alert", id: expect.any(String), organizationId: "org-1" },
            { topic: "alert", id: "alert-1", organizationId: "org-1", appId: "app-web" },
        ]);
    });

    it("resolves the open Alert once and queues its resolution", async () => {
        client.alert.findUnique.mockResolvedValueOnce(null);
        await alertService.resolve("SERVER_OFFLINE", "node-1");
        expect(client.alert.updateMany).not.toHaveBeenCalled();

        client.alert.findUnique.mockResolvedValue({ id: "alert-1", organizationId: "org-1" } as never);
        await alertService.resolve("SERVER_OFFLINE", "node-1");
        expect(client.alert.findUnique).toHaveBeenLastCalledWith({
            where: { openKey: "SERVER_OFFLINE:node-1" },
            select: { id: true, organizationId: true, appId: true },
        });
        expect(client.alert.updateMany).toHaveBeenCalledWith({
            where: { id: "alert-1", resolvedAt: null },
            data: { openKey: null, resolvedAt: expect.any(Date) },
        });
        expect(queued()).toEqual([
            [
                { alertId: "alert-1", event: "RESOLVED", recipient: "owner-1" },
                { alertId: "alert-1", event: "RESOLVED", recipient: "admin-1" },
                { alertId: "alert-1", event: "RESOLVED", recipient: "webhook:hook-1" },
                { alertId: "alert-1", event: "RESOLVED", recipient: "webhook:hook-2" },
            ],
        ]);

        // Another resolve got there first: the resolution is queued once.
        client.alert.updateMany.mockResolvedValue({ count: 0 });
        await alertService.resolve("SERVER_OFFLINE", "node-1");
        expect(client.alertDelivery.createMany).toHaveBeenCalledOnce();
    });
});

describe("Alert reconciliation", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        client.alert.createMany.mockResolvedValue({ count: 1 });
        client.alert.updateMany.mockResolvedValue({ count: 1 });
        client.organization.findUniqueOrThrow.mockResolvedValue(organization() as never);
        client.alert.findUnique.mockImplementation((async ({ where }: { where: { openKey: string } }) => ({
            id: where.openKey,
            organizationId: "org-1",
        })) as never);
    });

    it("opens new problems once, keeps open ones, and resolves what the check no longer sees", async () => {
        client.alert.findMany.mockResolvedValue([
            {
                subjectId: "node-1",
                computeId: "compute-1",
                detail: problem("node-1").detail,
                subjectName: "Server node-1",
                path: problem("node-1").path,
            },
            {
                subjectId: "node-2",
                computeId: "compute-1",
                detail: problem("node-2").detail,
                subjectName: "Server node-2",
                path: problem("node-2").path,
            },
        ] as never);

        await alertService.reconcile("SERVER_OFFLINE", [problem("node-1"), problem("node-3"), problem("node-3")]);

        expect(client.alert.findMany).toHaveBeenCalledWith({
            where: { kind: "SERVER_OFFLINE", resolvedAt: null },
            select: { subjectId: true, computeId: true, detail: true, subjectName: true, path: true },
        });
        const opened = client.alert.createMany.mock.calls.map(
            ([args]) => (args?.data as { subjectId: string }[] | undefined)?.[0]?.subjectId,
        );
        expect(opened).toEqual(["node-3"]);
        expect(client.alert.updateMany).toHaveBeenCalledOnce();
        expect(client.alert.updateMany).toHaveBeenCalledWith(
            expect.objectContaining({ where: { id: "SERVER_OFFLINE:node-2", resolvedAt: null } }),
        );
    });

    it("updates the detail of an open Alert whose problem changed, without notifying again", async () => {
        client.alert.findMany.mockResolvedValue([
            { subjectId: "volume-1", computeId: "compute-1", detail: "86% of its 10 GB is used." },
        ] as never);
        client.alert.createMany.mockResolvedValue({ count: 0 });
        await alertService.reconcile("VOLUME_FULL", [
            problem("volume-1", { kind: "VOLUME_FULL", detail: "97% of its 10 GB is used." }),
        ]);
        expect(client.alert.updateMany).toHaveBeenCalledWith({
            where: { openKey: "VOLUME_FULL:volume-1" },
            data: { detail: "97% of its 10 GB is used.", subjectName: "Server volume-1", path: "/compute/compute-1" },
        });
        expect(client.alertDelivery.createMany).not.toHaveBeenCalled();
    });

    it("leaves Alerts open for subjects the check could not look at", async () => {
        client.alert.findMany.mockResolvedValue([
            { subjectId: "volume-1", computeId: "compute-1" },
            { subjectId: "volume-2", computeId: "compute-2" },
        ] as never);
        await alertService.reconcile("VOLUME_FULL", [], (alert) => alert.computeId === "compute-1");
        expect(client.alert.updateMany).toHaveBeenCalledOnce();
        expect(client.alert.updateMany).toHaveBeenCalledWith(
            expect.objectContaining({ where: { id: "VOLUME_FULL:volume-1", resolvedAt: null } }),
        );
    });

    it("closes an Alert another one took over without a Resolved message", async () => {
        client.alert.findMany.mockResolvedValue([
            { subjectId: "node-1", computeId: "compute-1" },
            { subjectId: "node-2", computeId: "compute-1" },
        ] as never);
        await alertService.reconcile("SERVER_UNHEALTHY", [], undefined, (alert) => alert.subjectId === "node-1");
        expect(client.alert.updateMany).toHaveBeenCalledTimes(2);
        expect(client.alertDelivery.createMany).toHaveBeenCalledOnce();
        expect(client.alertDelivery.createMany).toHaveBeenCalledWith(
            expect.objectContaining({
                data: expect.arrayContaining([expect.objectContaining({ alertId: "SERVER_UNHEALTHY:node-2" })]),
            }),
        );
    });
});

describe("App Alerts", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        client.alert.createMany.mockResolvedValue({ count: 1 });
        client.organization.findUniqueOrThrow.mockResolvedValue(organization() as never);
    });

    it("names the App with its Project and Environment and links the Deployment that failed", async () => {
        client.app.findUnique.mockResolvedValue({
            name: "web",
            projectId: "p-1",
            environmentId: "env-1",
            project: { name: "Shop", organizationId: "org-1" },
            environment: { name: "Production", computeId: "compute-1" },
        } as never);
        await alertService.openForApp("app-1", "DEPLOYMENT_FAILED", "The build failed.", "dep-1");
        const [[{ data }]] = client.alert.createMany.mock.calls as unknown as [[{ data: Record<string, unknown>[] }]];
        expect(data[0]).toMatchObject({
            organizationId: "org-1",
            kind: "DEPLOYMENT_FAILED",
            subjectId: "app-1",
            subjectName: "web (Shop · Production)",
            path: "/deployments/dep-1",
            detail: "The build failed.",
            appId: "app-1",
            computeId: "compute-1",
            openKey: "DEPLOYMENT_FAILED:app-1",
        });
    });

    it("never alerts about a pull request preview or an App of an Environment Preview", async () => {
        client.app.findUnique.mockResolvedValueOnce({
            name: "web · PR #7",
            previewSourceAppId: "app-1",
            project: { name: "Shop", organizationId: "org-1" },
            environment: { name: "Previews", computeId: "compute-1" },
        } as never);
        await alertService.openForApp("preview-1", "DEPLOYMENT_FAILED", "The build failed.");
        client.app.findUnique.mockResolvedValueOnce({
            name: "web",
            previewSourceAppId: null,
            project: { name: "Shop", organizationId: "org-1" },
            environment: { name: "PR #7", computeId: "compute-1", type: "PREVIEW" },
        } as never);
        await alertService.openForApp("app-pr-7-web", "DEPLOYMENT_FAILED", "The build failed.");
        expect(client.alert.createMany).not.toHaveBeenCalled();
    });

    it("skips a deleted App and never throws", async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        client.app.findUnique.mockResolvedValueOnce(null);
        await alertService.openForApp("app-1", "REPLICA_CRASH_LOOP", "Crashing.");
        expect(client.alert.createMany).not.toHaveBeenCalled();

        client.app.findUnique.mockRejectedValueOnce(new Error("database down"));
        await expect(alertService.openForApp("app-1", "REPLICA_CRASH_LOOP", "Crashing.")).resolves.toBeUndefined();
        client.alert.findUnique.mockRejectedValueOnce(new Error("database down"));
        await expect(alertService.resolveForApp("app-1", "DEPLOYMENT_FAILED")).resolves.toBeUndefined();
        expect(warn).toHaveBeenCalledTimes(2);
        warn.mockRestore();
    });
});

describe("Alert pages and settings", () => {
    beforeEach(() => vi.clearAllMocks());

    it("lists every open Alert and the newest resolved in the last seven days, newest first, with whether this person read each", async () => {
        const at = (day: number) => new Date(`2026-09-${String(day).padStart(2, "0")}T12:00:00Z`);
        client.alert.findMany
            .mockResolvedValueOnce([{ id: "open-old", openedAt: at(1), reads: [] }] as never)
            .mockResolvedValueOnce([{ id: "resolved", openedAt: at(24), reads: [{ readAt: at(24) }] }] as never);
        vi.useFakeTimers({ now: new Date("2026-09-25T12:00:00Z"), toFake: ["Date"] });
        try {
            await expect(alertService.getVisible(OWNER)).resolves.toEqual([
                { id: "resolved", openedAt: at(24), read: true },
                { id: "open-old", openedAt: at(1), read: false },
            ]);
        } finally {
            vi.useRealTimers();
        }
        const [[open], [resolved]] = client.alert.findMany.mock.calls;
        // Open Alerts are never capped, so one opened long ago still counts in the sidebar and Needs attention.
        expect(open).toEqual(
            expect.objectContaining({
                where: { organizationId: "org-1", resolvedAt: null },
                orderBy: { openedAt: "desc" },
            }),
        );
        expect(open).not.toHaveProperty("take");
        expect(resolved).toEqual(
            expect.objectContaining({
                where: { organizationId: "org-1", resolvedAt: { gte: new Date("2026-09-18T12:00:00Z") } },
                take: 200,
                // The App an Alert is about, so its rows group and link by App, not by parsing its path.
                select: expect.objectContaining({
                    appId: true,
                    reads: { where: { userId: "user-1" }, select: { readAt: true } },
                }),
            }),
        );
    });

    it("asks only for a member's own Alerts, so others' cannot crowd theirs out", async () => {
        client.alert.findMany.mockResolvedValue([] as never);
        await alertService.getVisible(memberWith({ canAccessBackups: false }));
        expect(client.alert.findMany.mock.calls[0]?.[0]?.where).toEqual(
            expect.objectContaining({ OR: [{ appId: { in: ["app-1"] }, kind: { notIn: expect.any(Array) } }] }),
        );
    });

    it("shows an App's Alerts to whoever reads the App, a Backup's to Backups, and the rest to admins", () => {
        expect(visibleAlertsWhere(OWNER)).toEqual({});
        const backupKinds = ["BACKUP_FAILED", "BACKUP_OVERDUE", "BACKUP_STUCK"];
        const reader = visibleAlertsWhere(memberWith({ canAccessBackups: false }));
        expect(reader).toEqual({ OR: [{ appId: { in: ["app-1"] }, kind: { notIn: expect.any(Array) } }] });
        expect(reader.OR?.[0]?.kind).toEqual({ notIn: expect.arrayContaining(backupKinds) });
        expect(visibleAlertsWhere(memberWith({ canAccessBackups: true }))).toEqual({
            OR: [{ appId: { in: ["app-1"] } }, { appId: null, kind: { in: expect.arrayContaining(backupKinds) } }],
        });
        expect(visibleAlertsWhere({ ...OWNER, organizationRole: "member" })).toEqual({
            OR: [{ appId: { in: [] }, kind: { notIn: expect.any(Array) } }],
        });
    });

    it("reads and saves the Organization switch and the signed-in member's own", async () => {
        client.member.findUniqueOrThrow.mockResolvedValue({
            alertEmails: false,
            organization: { alertEmails: true },
        } as never);
        await expect(alertService.getEmailSettings("org-1", "user-1")).resolves.toEqual({
            organization: true,
            me: false,
        });
        await alertService.saveEmailSettings("org-1", "user-1", { organization: false, me: true });
        expect(client.organization.update).toHaveBeenCalledWith({
            where: { id: "org-1" },
            data: { alertEmails: false },
        });
        expect(client.member.update).toHaveBeenCalledWith({
            where: { organizationId_userId: { organizationId: "org-1", userId: "user-1" } },
            data: { alertEmails: true },
        });
    });
});
