import {
    createPrismaTestContext,
    createTestOrganizationAndCompute,
    createTestProjectAndEnvironment,
} from "@/__tests__/prisma-test.utils";

const mocks = vi.hoisted(() => ({ send: vi.fn(), deliverAlert: vi.fn() }));
vi.mock("@/server/platform/email.service", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@/server/platform/email.service")>()),
    default: { send: mocks.send },
}));
vi.mock("@/server/platform/notification.service", () => ({ default: { deliverAlert: mocks.deliverAlert } }));

import type { AlertKind } from "@prisma/client";
import alertService, { type AlertInput } from "@/server/alerts/alert.service";
import alertDeliveryService from "@/server/alerts/alert-delivery.service";
import alertDetectionService from "@/server/alerts/alert-detection.service";
import runtimeAlertsService from "@/server/alerts/runtime-alerts.service";
import appDomainService from "@/server/domains/app-domain.service";
import type { UserSession } from "@/shared/model/sim-session.model";

/** An owner's session in an Organization, as the Alerts page reads it. */
const ownerOf = (organizationId: string, userId: string): UserSession => ({
    userId,
    email: "owner@example.com",
    organizationId,
    organizationRole: "owner",
});

describe("Alerts", () => {
    const ctx = createPrismaTestContext("alerts");
    const db = () => ctx.getDataAccess().client;
    let organizationId: string;
    let computeId: string;

    async function member(email: string, role: string, overrides: { verified?: boolean; alertEmails?: boolean } = {}) {
        const user = await db().user.create({
            data: { id: crypto.randomUUID(), name: email, email, emailVerified: overrides.verified ?? true },
        });
        await db().member.create({
            data: {
                id: crypto.randomUUID(),
                organizationId,
                userId: user.id,
                role,
                alertEmails: overrides.alertEmails ?? true,
                createdAt: new Date(),
            },
        });
        return user.id;
    }

    const alert = (subjectId: string, kind: AlertKind = "SERVER_OFFLINE"): AlertInput => ({
        organizationId,
        kind,
        subjectId,
        subjectName: `Server ${subjectId}`,
        path: `/compute/${computeId}`,
        detail: "Fastploy has not heard from this Server.",
        computeId,
    });

    const deliveries = () =>
        db().alertDelivery.findMany({
            orderBy: [{ event: "asc" }, { recipient: "asc" }],
            select: { event: true, recipient: true },
        });

    beforeEach(async () => {
        vi.clearAllMocks();
        vi.stubEnv("FP_SMTP_URL", "smtp://127.0.0.1:1025");
        vi.stubEnv("PUBLIC_URL", "https://fastploy.example");
        const scope = await createTestOrganizationAndCompute("alerts");
        organizationId = scope.organization.id;
        computeId = scope.compute.id;
    });
    afterEach(() => vi.unstubAllEnvs());

    it("opens one Alert per subject and kind, even when it is seen many times at once", async () => {
        const owner = await member("owner@example.com", "owner");
        await Promise.all(Array.from({ length: 5 }, () => alertService.open(alert("node-1"))));

        expect(await db().alert.count()).toBe(1);
        expect(await deliveries()).toEqual([{ event: "OPENED", recipient: owner }]);
    });

    it("emails verified owners and admins who want Alert emails, and posts to each webhook that takes Alerts", async () => {
        const owner = await member("owner@example.com", "owner");
        const admin = await member("admin@example.com", "admin");
        await member("member@example.com", "member");
        await member("quiet@example.com", "admin", { alertEmails: false });
        await member("unverified@example.com", "owner", { verified: false });
        const webhook = (name: string, events: string[]) =>
            db().notificationWebhook.create({
                data: { organizationId, name, url: "encrypted", signingSecret: "encrypted", events },
            });
        const alerts = await webhook("Alerts", ["alerts", "deployment.failed"]);
        await webhook("Deployments", ["deployment.succeeded"]);

        await alertService.open(alert("node-1"));

        expect((await deliveries()).map(({ recipient }) => recipient).sort()).toEqual(
            [owner, admin, `webhook:${alerts.id}`].sort(),
        );
    });

    it("sends no email while the Organization turned Alert emails off", async () => {
        await member("owner@example.com", "owner");
        await db().organization.update({ where: { id: organizationId }, data: { alertEmails: false } });
        await alertService.open(alert("node-1"));
        expect(await db().alert.count()).toBe(1);
        expect(await deliveries()).toEqual([]);
    });

    it("resolves once, keeps the resolved Alert, and opens a new one if the problem returns", async () => {
        const owner = await member("owner@example.com", "owner");
        await alertService.open(alert("node-1"));
        await Promise.all([
            alertService.resolve("SERVER_OFFLINE", "node-1"),
            alertService.resolve("SERVER_OFFLINE", "node-1"),
        ]);

        const [resolved] = await db().alert.findMany();
        expect(resolved).toMatchObject({ openKey: null, resolvedAt: expect.any(Date) });
        expect(await deliveries()).toEqual([
            { event: "OPENED", recipient: owner },
            { event: "RESOLVED", recipient: owner },
        ]);

        await alertService.open(alert("node-1"));
        const alerts = await db().alert.findMany({ orderBy: { openedAt: "asc" } });
        expect(alerts.map(({ openKey }) => openKey)).toEqual([null, "SERVER_OFFLINE:node-1"]);
        await expect(alertService.getVisible(ownerOf(organizationId, owner))).resolves.toHaveLength(2);
    });

    it("keeps each person's read Alerts, only for their Organization's Alerts", async () => {
        const owner = await member("owner@example.com", "owner");
        await alertService.open(alert("node-1"));
        await alertService.open(alert("node-2"));
        await alertService.resolve("SERVER_OFFLINE", "node-2");
        const [open, resolved] = await db().alert.findMany({ orderBy: { subjectId: "asc" } });
        const session = ownerOf(organizationId, owner);
        const elsewhere = ownerOf("another-organization", owner);
        const readOf = async () =>
            Object.fromEntries((await alertService.getVisible(session)).map(({ id, read }) => [id, read]));
        expect(await readOf()).toEqual({ [open.id]: false, [resolved.id]: false });

        await alertService.setRead(session, [open.id, resolved.id, "elsewhere"], true);
        await alertService.setRead(session, [open.id], true);
        expect(await db().alertRead.count()).toBe(2);
        expect(await readOf()).toEqual({ [open.id]: true, [resolved.id]: true });
        await expect(alertService.getVisible(elsewhere)).resolves.toEqual([]);

        await alertService.setRead(session, [open.id], false);
        expect(await readOf()).toEqual({ [open.id]: false, [resolved.id]: true });
        await alertService.setRead(elsewhere, [open.id], true);
        expect(await readOf()).toEqual({ [open.id]: false, [resolved.id]: true });

        // A member without a group sees no Server's Alert, and cannot mark one.
        const withoutGroup = { ...session, organizationRole: "member" };
        await expect(alertService.getVisible(withoutGroup)).resolves.toEqual([]);
        await alertService.setRead(withoutGroup, [open.id], true);
        expect(await db().alertRead.count({ where: { alertId: open.id } })).toBe(0);
    });

    it("lists an old open Alert past many newer resolved ones, and a member's App Alert past others' Alerts", async () => {
        const { environment, project } = await createTestProjectAndEnvironment("alerts", organizationId, computeId);
        const app = await db().app.create({
            data: { name: "web", projectId: project.id, environmentId: environment.id },
        });
        await alertService.openForApp(app.id, "REPLICA_CRASH_LOOP", "A Replica keeps crashing.");
        const [appAlert] = await db().alert.findMany({ where: { appId: app.id } });
        await db().alert.update({
            where: { id: appAlert.id },
            data: { openedAt: new Date(Date.now() - 30 * 86_400_000) },
        });
        const hourAgo = new Date(Date.now() - 3_600_000);
        await db().alert.createMany({
            data: Array.from({ length: 250 }, (_, index) => ({
                ...alert(`node-${index}`),
                openedAt: hourAgo,
                resolvedAt: hourAgo,
            })),
        });

        const owner = await alertService.getVisible(ownerOf(organizationId, crypto.randomUUID()));
        expect(owner).toHaveLength(201);
        expect(owner.at(-1)?.id).toBe(appAlert.id);

        const now = new Date();
        const reader: UserSession = {
            ...ownerOf(organizationId, crypto.randomUUID()),
            organizationRole: "member",
            userGroup: {
                id: "group-1",
                name: "Readers",
                createdAt: now,
                updatedAt: now,
                canAccessBackups: false,
                everyProject: false,
                organizationId,
                roleProjectPermissions: [
                    {
                        projectId: project.id,
                        project: { apps: [{ id: app.id, name: "web" }] },
                        createApps: false,
                        deleteApps: false,
                        writeApps: false,
                        readApps: true,
                        roleAppPermissions: [],
                    },
                ],
            },
        };
        await expect(alertService.getVisible(reader)).resolves.toEqual([
            expect.objectContaining({ id: appAlert.id, read: false }),
        ]);
    });

    it("reconciles one kind: opens new problems, resolves those gone, and leaves other kinds alone", async () => {
        await alertService.open(alert("node-1"));
        await alertService.open(alert("node-2"));
        await alertService.open(alert("app-1", "DEPLOYMENT_FAILED"));

        await alertService.reconcile("SERVER_OFFLINE", [alert("node-2"), alert("node-3")]);

        const open = await db().alert.findMany({ where: { resolvedAt: null }, orderBy: { subjectId: "asc" } });
        expect(open.map(({ kind, subjectId }) => `${kind}:${subjectId}`)).toEqual([
            "DEPLOYMENT_FAILED:app-1",
            "SERVER_OFFLINE:node-2",
            "SERVER_OFFLINE:node-3",
        ]);
    });

    it("opens and resolves the other Alerts of a kind past one that can't be written", async () => {
        const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
        await alertService.open(alert("node-9"));
        // Deleted since the check read it.
        const gone = { ...alert("node-0"), computeId: crypto.randomUUID() };
        const others = Array.from({ length: 12 }, (_, index) => alert(`node-1${index}`));

        await alertService.reconcile("SERVER_OFFLINE", [gone, ...others]);

        const open = await db().alert.findMany({ where: { resolvedAt: null }, select: { subjectId: true } });
        expect(new Set(open.map(({ subjectId }) => subjectId))).toEqual(
            new Set(others.map(({ subjectId }) => subjectId)),
        );
        expect(logged).toHaveBeenCalledExactlyOnceWith(
            expect.stringContaining("The SERVER_OFFLINE Alert of node-0 was not written."),
            expect.anything(),
        );
        logged.mockRestore();
    });

    it("removes Alerts with the App or Compute they are about", async () => {
        const { environment, project } = await createTestProjectAndEnvironment("alerts", organizationId, computeId);
        const app = await db().app.create({
            data: { name: "web", projectId: project.id, environmentId: environment.id },
        });
        await alertService.openForApp(app.id, "REPLICA_CRASH_LOOP", "A Replica keeps crashing.");
        await alertService.open(alert("node-1"));
        const [appAlert] = await db().alert.findMany({ where: { appId: app.id } });
        expect(appAlert).toMatchObject({
            subjectName: "web (alerts Project · Production)",
            path: `/${project.id}/${environment.id}/${app.id}`,
        });

        await db().app.delete({ where: { id: app.id } });
        expect(await db().alert.count({ where: { kind: "REPLICA_CRASH_LOOP" } })).toBe(0);
        await db().compute.delete({ where: { id: computeId } });
        expect(await db().alert.count()).toBe(0);
    });

    it("resolves a deleted App's open Alerts, and still sends their Resolved message once the App's rows are gone", async () => {
        const owner = await member("owner@example.com", "owner");
        mocks.send.mockResolvedValue(undefined);
        const { environment, project } = await createTestProjectAndEnvironment("alerts", organizationId, computeId);
        const app = await db().app.create({
            data: { name: "web", projectId: project.id, environmentId: environment.id },
        });
        await alertService.openForApp(app.id, "DEPLOYMENT_FAILED", "A Replica keeps restarting.");
        await alertDeliveryService.sendDue();

        await alertService.resolveForDeletedApp(app.id);
        await db().app.delete({ where: { id: app.id } });
        await alertDeliveryService.sendDue();

        const [resolved] = await db().alert.findMany({ where: { kind: "DEPLOYMENT_FAILED" } });
        expect(resolved).toMatchObject({ appId: null, openKey: null, resolvedAt: expect.any(Date) });
        expect(await deliveries()).toEqual([
            { event: "OPENED", recipient: owner },
            { event: "RESOLVED", recipient: owner },
        ]);
        expect(mocks.send).toHaveBeenCalledTimes(2);
        expect(mocks.send).toHaveBeenLastCalledWith(
            "owner@example.com",
            expect.objectContaining({ subject: expect.stringMatching(/^Resolved/) }),
        );
    });

    it("saves the Organization switch and the member's own", async () => {
        const owner = await member("owner@example.com", "owner");
        await alertService.saveEmailSettings(organizationId, owner, { organization: false, me: false });
        await expect(alertService.getEmailSettings(organizationId, owner)).resolves.toEqual({
            organization: false,
            me: false,
        });
    });

    describe("deliveries", () => {
        it("sends each queued delivery once and records it", async () => {
            const owner = await member("owner@example.com", "owner");
            mocks.send.mockResolvedValue(undefined);
            await alertService.open(alert("node-1"));

            await Promise.all([alertDeliveryService.sendDue(), alertDeliveryService.sendDue()]);
            await alertDeliveryService.sendDue();

            expect(mocks.send).toHaveBeenCalledOnce();
            expect(mocks.send).toHaveBeenCalledWith("owner@example.com", {
                subject: "Server offline: Server node-1",
                html: expect.stringContaining("https://fastploy.example/compute/"),
                text: expect.stringContaining("Compute: alerts Compute\nOrganization: alerts Organization"),
            });
            const [delivery] = await db().alertDelivery.findMany({ where: { recipient: owner } });
            expect(delivery).toMatchObject({ attempts: 1, sentAt: expect.any(Date), lastError: null });
        });

        it("keeps a failed delivery for a later attempt", async () => {
            await member("owner@example.com", "owner");
            mocks.send.mockRejectedValue(new Error("Email delivery failed. Try again later."));
            await alertService.open(alert("node-1"));

            await alertDeliveryService.sendDue();
            await alertDeliveryService.sendDue();

            expect(mocks.send).toHaveBeenCalledOnce();
            const [delivery] = await db().alertDelivery.findMany();
            expect(delivery).toMatchObject({
                attempts: 1,
                sentAt: null,
                lastError: "Email delivery failed. Try again later.",
            });
            expect(delivery.nextAttemptAt.getTime()).toBeGreaterThan(Date.now());
        });
    });

    describe("checks", () => {
        it("finds Servers without a session or a heartbeat for five minutes, and resolves them once they are back", async () => {
            vi.spyOn(process, "uptime").mockReturnValue(3600);
            const tenMinutesAgo = new Date(Date.now() - 10 * 60_000);
            const server = (name: string, lastSeenAt: Date | null) =>
                db().computeNode.create({
                    data: {
                        computeId,
                        name,
                        privateIp: `10.0.0.${name.at(-1)}`,
                        networkInterface: "eth0",
                        agentCredentialHash: crypto.randomUUID(),
                        status: "ACTIVE",
                        lastSeenAt,
                    },
                });
            const quiet = await server("server-1", tenMinutesAgo);
            await server("server-2", new Date());
            const withSession = await server("server-3", tenMinutesAgo);
            await db().agentSession.create({
                data: {
                    id: crypto.randomUUID(),
                    serverId: withSession.id,
                    gatewayInstance: "gateway-1",
                    gatewayUrl: "http://gateway.internal",
                    protocol: 1,
                    capabilities: [],
                    agentVersion: "1.0.0",
                    connectedAt: tenMinutesAgo,
                    renewedAt: new Date(),
                },
            });
            const removing = await server("server-4", null);
            await db().computeNodeCleanupTask.create({ data: { nodeId: removing.id } });

            await runtimeAlertsService.checkServers();
            const open = await db().alert.findMany({ where: { resolvedAt: null } });
            expect(open.map(({ subjectId, kind }) => [subjectId, kind])).toEqual([[quiet.id, "SERVER_OFFLINE"]]);

            // A runtime heartbeat is contact too.
            await db().serverEventCursor.create({
                data: { serverId: quiet.id, epoch: "e", sequence: 0, heartbeatAt: new Date() },
            });
            await runtimeAlertsService.checkServers();
            expect(await db().alert.count({ where: { resolvedAt: null } })).toBe(0);
        });

        const backupSchedule = async () => {
            const storage = await db().objectStorageConnection.create({
                data: {
                    organizationId,
                    name: "S3",
                    bucketName: "backups",
                    endpoint: "https://s3.example.com",
                    region: "eu",
                    encryptedAccessKeyId: "encrypted",
                    encryptedSecretKey: "encrypted",
                },
            });
            const policy = await db().backupPolicy.create({
                data: {
                    organizationId,
                    computeId,
                    storageConnectionId: storage.id,
                    name: "Nightly",
                    kind: "DATABASE_LOGICAL",
                    schedule: "0 1 * * *",
                    encryptedRecoveryKey: "encrypted",
                },
            });
            const run = (status: string, minutesAgo: number) =>
                db().backupRun.create({
                    data: {
                        organizationId,
                        computeId,
                        policyId: policy.id,
                        status,
                        errorMessage: status === "FAILED" ? "Backup Job failed in the Compute." : null,
                        createdAt: new Date(Date.now() - minutesAgo * 60_000),
                    },
                });
            return { policy, run };
        };

        it("reports a backup schedule whose latest Backup failed, until one succeeds", async () => {
            const { policy, run } = await backupSchedule();
            await run("COMPLETED", 120);
            await run("FAILED", 60);
            await run("RUNNING", 1);

            await alertDetectionService.checkBackups();
            const [opened] = await db().alert.findMany({ where: { kind: "BACKUP_FAILED" } });
            expect(opened).toMatchObject({
                subjectId: policy.id,
                subjectName: "Nightly",
                detail: "The latest Backup failed. Backup Job failed in the Compute.",
                resolvedAt: null,
            });

            await run("COMPLETED", 0);
            await alertDetectionService.checkBackups();
            expect(await db().alert.count({ where: { kind: "BACKUP_FAILED", resolvedAt: null } })).toBe(0);
        });

        it("keeps a failed restore test open while a newer Backup waits for its own test", async () => {
            const { run } = await backupSchedule();
            const tested = async (minutesAgo: number, status?: string) => {
                const { id: runId } = await run("COMPLETED", minutesAgo);
                const artifact = await db().backupArtifact.create({ data: { runId, kind: "DATABASE_LOGICAL" } });
                if (status) {
                    await db().backupVerification.create({
                        data: { artifactId: artifact.id, status, errorMessage: "No tables came back." },
                    });
                }
                return artifact;
            };
            await tested(60, "FAILED");
            const newer = await tested(0);

            await alertDetectionService.checkBackups();
            expect(await db().alert.findMany({ where: { kind: "BACKUP_FAILED", resolvedAt: null } })).toEqual([
                expect.objectContaining({
                    detail: "The latest Backup failed its Test restore. No tables came back.",
                }),
            ]);

            await db().backupVerification.create({ data: { artifactId: newer.id, status: "COMPLETED" } });
            await alertDetectionService.checkBackups();
            expect(await db().alert.count({ where: { kind: "BACKUP_FAILED", resolvedAt: null } })).toBe(0);
        });

        it("resolves a failed restore test once restore tests are turned off", async () => {
            const { policy, run } = await backupSchedule();
            const { id: runId } = await run("COMPLETED", 60);
            const artifact = await db().backupArtifact.create({ data: { runId, kind: "DATABASE_LOGICAL" } });
            await db().backupVerification.create({
                data: { artifactId: artifact.id, status: "FAILED", errorMessage: "No tables came back." },
            });
            await alertDetectionService.checkBackups();
            expect(await db().alert.count({ where: { kind: "BACKUP_FAILED", resolvedAt: null } })).toBe(1);

            await db().backupPolicy.update({ where: { id: policy.id }, data: { verificationMode: "MANUAL" } });
            await run("COMPLETED", 0);
            await alertDetectionService.checkBackups();
            expect(await db().alert.findMany({ where: { kind: "BACKUP_FAILED" } })).toEqual([
                expect.objectContaining({ subjectId: policy.id, resolvedAt: expect.any(Date) }),
            ]);
        });

        it("reports certificates that failed or expire soon, from what Route syncs recorded", async () => {
            const { environment, project } = await createTestProjectAndEnvironment("certs", organizationId, computeId);
            const app = await db().app.create({
                data: { name: "web", projectId: project.id, environmentId: environment.id },
            });
            const route = await db().appDomain.create({
                data: {
                    hostname: "web.acme.fastploy.app",
                    port: 80,
                    appId: app.id,
                    certificateFailedAt: new Date(),
                    certificateExpiresAt: new Date(Date.now() + 3 * 24 * 60 * 60_000),
                },
            });

            await alertDetectionService.checkCertificates();
            const kinds = (await db().alert.findMany({ where: { resolvedAt: null } })).map(({ kind }) => kind).sort();
            expect(kinds).toEqual(["CERTIFICATE_EXPIRING", "CERTIFICATE_FAILED"]);

            await db().appDomain.update({
                where: { id: route.id },
                data: { certificateFailedAt: null, certificateExpiresAt: new Date(Date.now() + 80 * 24 * 60 * 60_000) },
            });
            await alertDetectionService.checkCertificates();
            expect(await db().alert.count({ where: { resolvedAt: null } })).toBe(0);
        });

        it("names a failed certificate's cause, links its Domain, and stays open while a sync stops short of it", async () => {
            const { environment, project } = await createTestProjectAndEnvironment("certs", organizationId, computeId);
            const app = await db().app.create({
                data: { name: "web", projectId: project.id, environmentId: environment.id },
            });
            const domain = await db().domain.create({
                data: { organizationId, name: "example.com", status: "VERIFIED" },
            });
            const route = await db().appDomain.create({
                data: {
                    hostname: "shop.example.com",
                    // The App has no such port, so a sync stops before the certificate.
                    port: 4000,
                    appId: app.id,
                    domainId: domain.id,
                    certificateFailedAt: new Date(),
                    certificateError: "CAA record for example.com prevents issuance",
                },
            });

            await alertDetectionService.checkCertificates();
            expect(await db().alert.findMany({ where: { resolvedAt: null } })).toEqual([
                expect.objectContaining({
                    kind: "CERTIFICATE_FAILED",
                    subjectName: "example.com",
                    path: `/domains?domain=${domain.id}`,
                    detail: "A CAA record on example.com doesn't allow Let's Encrypt. Allow letsencrypt.org in it, or remove it.",
                }),
            ]);

            await appDomainService.sync(route.id);
            expect(await db().appDomain.findUniqueOrThrow({ where: { id: route.id } })).toMatchObject({
                status: "ERROR",
                certificateError: "CAA record for example.com prevents issuance",
            });
            await alertDetectionService.checkCertificates();
            expect(await db().alert.count({ where: { resolvedAt: null } })).toBe(1);
            expect(await db().alertDelivery.count({ where: { event: "RESOLVED" } })).toBe(0);
        });
    });
});
