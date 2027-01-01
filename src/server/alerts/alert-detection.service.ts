import { type AlertKind, Prisma } from "@prisma/client";
import { dateFormat } from "@/shared/format/date";
import { formatBytes } from "@/shared/format/number";
import type { AppVolumeMonitoringUsageModel } from "@/shared/model/app-volume-monitoring-usage.model";
import { appPath, serverPath } from "@/shared/utils/dashboard-paths.utils";
import type { SecurityFinding } from "@/shared/utils/server-security-findings.utils";
import dataAccess from "../adapters/db.client";
import { SCHEDULE_HOLDS_DATA, STOPPED_DATABASE_SCHEDULE } from "../backups/backup-policy.utils";
import backupRunReconcilerService from "../backups/backup-run-reconciler.service";
import { RUNNER_TIMEOUT_SECONDS } from "../backups/backup-task.utils";
import { isUntested } from "../backups/test-restore-failure.utils";
import serverSecurityService from "../compute/server-security.service";
import acmeDelegationService from "../domains/acme-delegation.service";
import { coveredByDomainCertificate } from "../domains/certificate-name.utils";
import usageSamplerService from "../metrics/usage-sampler.service";
import volumeService from "../runtime/volume.service";
import { quarantineWords, type StorageReport, VOLUME_SPACE_LOW_BELOW, volumeSpaceWords } from "../runtime/volume.utils";
import alertService, { type AlertInput, appSubjectName, computeSubjectName, serverSubjectName } from "./alert.service";
import { missedBackupSlot } from "./backup-overdue.utils";
import {
    type CertificateAlertSubject,
    certificateExpiringDetail,
    certificateFailedDetail,
} from "./certificate-cause.utils";
import runtimeAlertsService from "./runtime-alerts.service";
import { serverAlert } from "./runtime-alerts.utils";

// Alert details and emails are stored or sent once, for readers in any zone: their times stay in UTC.
const { formatDateTime } = dateFormat("UTC");

/** Certificates renew 30 days before they expire, so one this close has failed to renew for two weeks. */
const CERTIFICATE_WARNING_MS = 14 * 24 * 60 * 60_000;
const VOLUME_FULL_RATIO = 0.85;
const OS_SUPPORT_FINDINGS = new Set(["os-unsupported", "os-support-ending"]);
/** Give the minute scheduler a full turn after a database starts before reporting a missed slot. */
const BACKUP_RESUME_GRACE_MS = 2 * 60_000;
const RESTORE_START_STUCK_MS = 25 * 60_000;
/** Past its runner's deadline, at which its Server stops the task. */
const RESTORE_RUN_STUCK_MS = RUNNER_TIMEOUT_SECONDS * 1000 + 30 * 60_000;
const RESTORE_WAITING = ["PREPARING", "PENDING"];
const RESTORE_STARTED = ["RUNNING", "FINALIZING", "CANCELLING"];
/** A sign-in Alert lists the sign-ins of this long, and closes once none is this recent. */
const SIGN_IN_ALERT_MS = 24 * 60 * 60_000;
const SIGN_INS_PER_ALERT = 3;
const OLD_BACKUPS_GRACE_MS = 24 * 60 * 60_000;
/** The Servers tab lists the rest. */
const FINDINGS_PER_ALERT = 2;

/** A Server has at most one open Alert of each kind. */
const SECURITY_ALERTS: { kind: AlertKind; matches: (finding: SecurityFinding) => boolean }[] = [
    {
        kind: "SERVER_SECURITY_UPDATES",
        matches: (finding) => finding.id === "security-updates" && finding.severity === "high",
    },
    { kind: "SERVER_PORT_EXPOSED", matches: (finding) => finding.id.startsWith("exposed-port:tcp:") },
    { kind: "SERVER_PORT_BLOCKED", matches: (finding) => finding.id.startsWith("blocked-port:tcp:") },
    {
        kind: "SERVER_OS_UNSUPPORTED",
        matches: (finding) =>
            OS_SUPPORT_FINDINGS.has(finding.id) && (finding.severity === "critical" || finding.severity === "high"),
    },
    {
        kind: "SERVER_SECURITY_RISK",
        matches: (finding) => finding.severity === "critical" && !OS_SUPPORT_FINDINGS.has(finding.id),
    },
];

const certificateAppDomainSelect = {
    hostname: true,
    certificateFailedAt: true,
    certificateExpiresAt: true,
    certificateError: true,
    domain: { select: { id: true, name: true, acmeDelegation: { select: { label: true } } } },
    app: {
        select: {
            id: true,
            project: { select: { organizationId: true } },
            environment: { select: { computeId: true } },
        },
    },
} satisfies Prisma.AppDomainSelect;

type CertificateAppDomain = Prisma.AppDomainGetPayload<{ select: typeof certificateAppDomainSelect }>;

const backupSubject = {
    id: true,
    name: true,
    organizationId: true,
    computeId: true,
    appId: true,
    app: { select: { project: { select: { name: true } }, environment: { select: { name: true } } } },
} as const;

/** When the App first ran. */
const FIRST_RUN = {
    where: { status: "APPLIED" },
    orderBy: { createdAt: "asc" },
    take: 1,
    select: { createdAt: true },
} satisfies Prisma.App$deploymentsArgs;

const leftBackups = (now: Date) =>
    ({
        deletedAt: { lt: new Date(now.getTime() - OLD_BACKUPS_GRACE_MS) },
        storageClearedAt: null,
        storageProblem: { not: null },
    }) satisfies Prisma.BackupPolicyWhereInput;

type BackupSubject = {
    id: string;
    name: string;
    organizationId: string;
    computeId: string;
    appId?: string | null;
    app?: { project: { name: string }; environment: { name: string } } | null;
};

function scheduleName(schedule: Pick<BackupSubject, "name" | "app">) {
    return schedule.app ? appSubjectName(schedule.name, schedule.app) : schedule.name;
}

function testEnded(errorCode: string | null) {
    if (isUntested(errorCode)) return "The latest Backup could not be tested.";
    if (errorCode === "SHRANK_SINCE_PREVIOUS") return "The latest Backup restores, but holds less than the one before.";
    return "The latest Backup failed its Test restore.";
}

function backupAlert(schedule: BackupSubject, kind: "BACKUP_FAILED" | "BACKUP_OVERDUE", detail: string): AlertInput {
    return {
        organizationId: schedule.organizationId,
        kind,
        subjectId: schedule.id,
        subjectName: scheduleName(schedule),
        path: "/backups",
        detail: detail.trim(),
        appId: schedule.appId ?? undefined,
        computeId: schedule.computeId,
    };
}

/** A filter for the newest row of each group, from a groupBy of the latest creation time. */
function latestRows<K extends string>(groups: ({ _max: { createdAt: Date | null } } & Record<K, string>)[], key: K) {
    return groups.flatMap((group) => {
        const createdAt = group._max.createdAt;
        return createdAt ? [{ [key]: group[key], createdAt } as Record<K, string> & { createdAt: Date }] : [];
    });
}

/**
 * App domains of one hostname share a certificate, as do the hostnames one label below a Domain, and a Compute's
 * generated domains share its wildcard. The Alert links to the Domains entry, which lists every hostname it serves.
 */
function certificateAlert(
    appDomain: CertificateAppDomain,
    kind: AlertKind,
    detail: (subject: CertificateAlertSubject) => string,
): AlertInput {
    const { subjectId, subjectName, entry, ...subject } = certificateSubject(appDomain);
    return {
        organizationId: appDomain.app.project.organizationId,
        kind,
        subjectId,
        subjectName,
        path: `/domains?${new URLSearchParams({ domain: entry })}`,
        detail: detail(subject),
        computeId: appDomain.app.environment.computeId,
    };
}

function certificateSubject(appDomain: CertificateAppDomain) {
    if (!appDomain.domain) {
        const builtInDomain = appDomain.hostname.slice(appDomain.hostname.indexOf(".") + 1);
        return {
            subjectId: `${appDomain.app.environment.computeId}/compute`,
            subjectName: `*.${builtInDomain}`,
            entry: builtInDomain,
            name: `*.${builtInDomain}`,
            builtIn: true,
        };
    }
    const delegation = appDomain.domain.acmeDelegation;
    const shared = {
        entry: appDomain.domain.id,
        builtIn: false,
        challengeTarget: delegation ? acmeDelegationService.target(delegation) : undefined,
    };
    const computeId = appDomain.app.environment.computeId;
    if (coveredByDomainCertificate(appDomain.hostname, appDomain.domain.name)) {
        return {
            subjectId: `${computeId}/${appDomain.domain.name}`,
            subjectName: appDomain.domain.name,
            name: appDomain.domain.name,
            ...shared,
        };
    }
    return {
        subjectId: `${computeId}/${appDomain.hostname}`,
        subjectName: appDomain.hostname,
        name: appDomain.hostname,
        ...shared,
    };
}

/** The newest sign-ins first, as "root from 203.0.113.4 by SSH key at 2026-10-23 09:00 UTC". */
function signInsDetail(signIns: { summary: string; createdAt: Date }[]) {
    const shown = signIns
        .slice(0, SIGN_INS_PER_ALERT)
        .map(({ summary, createdAt }) => `${summary.replace(/^Sign-in: /, "")} at ${formatDateTime(createdAt)}`);
    const more = signIns.length - SIGN_INS_PER_ALERT;
    return [
        "Someone signed in to this Server. If nobody on your team expected it, check the Server and remove keys you do not know on the Security tab.",
        ...shown,
        ...(more > 0 ? [`And ${more} more on the Security tab.`] : []),
    ].join("\n");
}

function findingsDetail(findings: SecurityFinding[]) {
    const shown = findings.slice(0, FINDINGS_PER_ALERT).map((finding) => `${finding.title}. ${finding.remedy}`);
    const more = findings.length - FINDINGS_PER_ALERT;
    return more > 0 ? `${shown.join(" ")} And ${more} more on the Security tab.` : shown.join(" ");
}

/** A Volume grows by itself long before it is this full, unless its largest size or its Server's room keeps it from it. */
const volumeRemedy = ({ capacityBytes, maxBytes }: AppVolumeMonitoringUsageModel) =>
    capacityBytes < maxBytes
        ? "its Server has no room to let it grow. Move it to another Server, or delete Volumes there, before writes fail."
        : "it is at its largest size. Raise that on the App's Storage tab, or free up space, before writes fail.";

function volumeAlert(organizationId: string, volume: AppVolumeMonitoringUsageModel, ratio: number): AlertInput {
    return {
        organizationId,
        kind: "VOLUME_FULL",
        subjectId: volume.volumeId,
        subjectName: appSubjectName(`${volume.mountPath} of ${volume.appName}`, {
            project: { name: volume.projectName },
            environment: { name: volume.environmentName },
        }),
        path: appPath({ ...volume, tab: "storage" }),
        detail: `${Math.round(ratio * 100)}% of its ${formatBytes(volume.capacityBytes)} is used, and ${volumeRemedy(volume)}`,
        appId: volume.appId,
        computeId: volume.computeId,
    };
}

/**
 * Servers, Replicas and Apps not running are the runtime's rows to judge; a failed Deployment opens its Alert where it
 * fails.
 */
class AlertDetectionService {
    /** Reads only the database; cheap enough for every minute. */
    async checkRecords(): Promise<void> {
        const checks = [
            () => runtimeAlertsService.checkServers(),
            () => runtimeAlertsService.checkReplicas(),
            () => this.checkBackups(),
            () => this.checkOldBackups(),
            () => this.checkCertificates(),
            () => this.checkServerSecurity(),
            () => this.checkServerSignIns(),
            () => this.checkSystemUpdates(),
            () => this.checkFastployUpdates(),
            () => this.checkStuckRuns(),
        ];
        await Promise.all(
            checks.map((check) => check().catch((error) => console.error("[Alerts] A check failed.", error))),
        );
    }

    /**
     * Only findings worth an email: updates waiting a week, a port the outside scan reached, a Fastploy port something
     * blocks, an OS within 90 days of losing fixes, or another critical finding.
     */
    async checkServerSecurity(now = new Date()): Promise<void> {
        const servers = await serverSecurityService.findingsForActiveServers(now);
        const problems = new Map<AlertKind, AlertInput[]>(SECURITY_ALERTS.map(({ kind }) => [kind, []]));
        for (const server of servers) {
            for (const { kind, matches } of SECURITY_ALERTS) {
                const findings = server.findings?.filter(matches) ?? [];
                if (findings.length === 0) continue;
                problems.get(kind)?.push({
                    organizationId: server.organizationId,
                    kind,
                    subjectId: server.id,
                    subjectName: serverSubjectName(server.name, server.computeName),
                    path: serverPath(server.computeId, server.name),
                    detail: findingsDetail(findings),
                    computeId: server.computeId,
                });
            }
        }
        const unread = new Set(servers.flatMap(({ id, findings }) => (findings ? [] : [id])));
        const covers = ({ subjectId }: { subjectId: string }) => !unread.has(subjectId);
        await Promise.all(Array.from(problems, ([kind, list]) => alertService.reconcile(kind, list, covers)));
    }

    /** Fastploy never signs in to a Server, so each of these came from someone outside it. */
    async checkServerSignIns(now = new Date()): Promise<void> {
        const signIns = await dataAccess.client.securityActivity.findMany({
            where: {
                action: "server.sign_in",
                nodeId: { not: null },
                createdAt: { gte: new Date(now.getTime() - SIGN_IN_ALERT_MS) },
            },
            orderBy: { createdAt: "desc" },
            select: {
                nodeId: true,
                serverName: true,
                summary: true,
                createdAt: true,
                computeId: true,
                compute: { select: { name: true, organizationId: true } },
            },
        });
        const byServer = Map.groupBy(signIns, ({ nodeId }) => nodeId ?? "");
        await alertService.reconcile(
            "SERVER_SIGN_IN",
            Array.from(byServer, ([nodeId, [latest, ...older]]) => ({
                organizationId: latest.compute.organizationId,
                kind: "SERVER_SIGN_IN" as const,
                subjectId: nodeId,
                subjectName: serverSubjectName(latest.serverName, latest.compute.name),
                path: `/compute/${latest.computeId}?tabName=security`,
                detail: signInsDetail([latest, ...older]),
                computeId: latest.computeId,
            })),
            () => true,
            () => true,
        );
    }

    /**
     * A newer Backup still waiting for its test leaves a failed test open. Paused and deleted schedules are neither
     * failing nor overdue, and one is overdue only from its App's first run: until then it has nothing to back up.
     */
    async checkBackups(now = new Date()): Promise<void> {
        const live = { deletedAt: null, enabled: true };
        const recent = new Date(now.getTime() - BACKUP_RESUME_GRACE_MS);
        const finished = { status: { in: ["COMPLETED", "FAILED"] } };
        const latest = await dataAccess.client.backupRun.groupBy({
            by: ["policyId"],
            where: { ...finished, policy: live },
            _max: { createdAt: true },
        });
        const [failed, tested, schedules] = await Promise.all([
            dataAccess.client.backupRun.findMany({
                where: { status: "FAILED", OR: latestRows(latest, "policyId") },
                select: { errorMessage: true, policy: { select: backupSubject } },
            }),
            // Only schedules that still test their Backups: turning tests off resolves a failed one.
            dataAccess.client.backupRun.findMany({
                where: {
                    status: "COMPLETED",
                    policy: { ...live, verificationMode: { not: "MANUAL" } },
                    artifact: { verifications: { some: finished } },
                },
                orderBy: { createdAt: "desc" },
                distinct: ["policyId"],
                select: {
                    policy: { select: backupSubject },
                    artifact: {
                        select: {
                            verifications: {
                                where: finished,
                                orderBy: { createdAt: "desc" },
                                take: 1,
                                select: { status: true, errorCode: true, errorMessage: true },
                            },
                        },
                    },
                },
            }),
            // ponytail: every live schedule each minute; page through them once there are thousands.
            dataAccess.client.backupPolicy.findMany({
                where: { ...live, ...SCHEDULE_HOLDS_DATA, NOT: STOPPED_DATABASE_SCHEDULE },
                select: {
                    ...backupSubject,
                    schedule: true,
                    createdAt: true,
                    kind: true,
                    app: {
                        select: {
                            ...backupSubject.app.select,
                            deployments: FIRST_RUN,
                            rollouts: {
                                where: {
                                    replicas: { gt: 0 },
                                    OR: [{ startedAt: { gt: recent } }, { acceptedAt: { gt: recent } }],
                                },
                                take: 1,
                                select: { id: true },
                            },
                        },
                    },
                    runs: {
                        where: { status: "COMPLETED" },
                        orderBy: { createdAt: "desc" },
                        take: 1,
                        select: { createdAt: true },
                    },
                    _count: { select: { runs: { where: { status: { in: ["PENDING", "RUNNING"] } } } } },
                },
            }),
        ]);
        const untested = tested.flatMap(({ policy, artifact }) => {
            const verification = artifact?.verifications[0];
            return verification?.status === "FAILED" ? [{ schedule: policy, ...verification }] : [];
        });
        await alertService.reconcile("BACKUP_FAILED", [
            ...failed.map(({ errorMessage, policy }) =>
                backupAlert(policy, "BACKUP_FAILED", `The latest Backup failed. ${errorMessage ?? ""}`),
            ),
            ...untested
                .filter(({ schedule }) => !failed.some(({ policy }) => policy.id === schedule.id))
                .map(({ schedule, errorCode, errorMessage }) => {
                    return backupAlert(schedule, "BACKUP_FAILED", `${testEnded(errorCode)} ${errorMessage ?? ""}`);
                }),
        ]);
        // A failing schedule's Backup failed Alert says why; one still running is judged by the stuck check.
        const failing = new Set(failed.map(({ policy }) => policy.id));
        const resuming = new Set(
            schedules.filter((row) => row.kind !== "VOLUME" && row.app?.rollouts?.length).map((row) => row.id),
        );
        await alertService.reconcile(
            "BACKUP_OVERDUE",
            schedules.flatMap((schedule) => {
                if (resuming.has(schedule.id) || failing.has(schedule.id) || schedule._count?.runs) return [];
                const ranAt = schedule.app?.deployments[0]?.createdAt ?? schedule.createdAt;
                const since = new Date(Math.max(ranAt.getTime(), schedule.createdAt.getTime()));
                const missed = missedBackupSlot(schedule.schedule, since, schedule.runs[0]?.createdAt, now);
                return missed
                    ? [
                          backupAlert(
                              schedule,
                              "BACKUP_OVERDUE",
                              `No Backup has run since the one due ${formatDateTime(missed)}, and none failed, so Fastploy could not start them. Check that its Compute is connected on the Compute page.`,
                          ),
                      ]
                    : [];
            }),
            ({ subjectId }) => !resuming.has(subjectId),
        );
    }

    /** Of deleted schedules, on a person's own storage; a day's grace leaves the first failure to the next daily try. */
    async checkOldBackups(now = new Date()): Promise<void> {
        const connections = await dataAccess.client.objectStorageConnection.findMany({
            where: { managed: false, deletedAt: null, backupPolicies: { some: leftBackups(now) } },
            select: {
                id: true,
                name: true,
                organizationId: true,
                backupPolicies: { where: leftBackups(now), select: { name: true, storageProblem: true } },
            },
        });
        await alertService.reconcile(
            "BACKUP_CLEANUP_FAILED",
            connections.map(({ id, name, organizationId, backupPolicies }) => ({
                organizationId,
                kind: "BACKUP_CLEANUP_FAILED",
                subjectId: id,
                subjectName: name,
                path: "/settings/integrations",
                detail: `This storage still holds Backups of ${backupPolicies.length === 1 ? "a deleted schedule" : `${backupPolicies.length} deleted schedules`}, because Fastploy could not delete them. Check that the storage is reachable and that its key may delete.\n${backupPolicies[0].storageProblem}`,
            })),
        );
    }

    /** Happens when nothing can reach their Compute or the reconciler that closes them is stuck. */
    async checkStuckRuns(now = new Date()): Promise<void> {
        const [backups, restores] = await Promise.all([
            backupRunReconcilerService.findStuckRuns(now),
            dataAccess.client.restoreRun.findMany({
                where: {
                    OR: [
                        {
                            status: { in: RESTORE_WAITING },
                            updatedAt: { lt: new Date(now.getTime() - RESTORE_START_STUCK_MS) },
                        },
                        {
                            status: { in: RESTORE_STARTED },
                            createdAt: { lt: new Date(now.getTime() - RESTORE_RUN_STUCK_MS) },
                        },
                    ],
                },
                select: { id: true, organizationId: true, computeId: true, targetApp: { select: { name: true } } },
            }),
        ]);
        const policies = await dataAccess.client.backupPolicy.findMany({
            where: { id: { in: backups.map(({ policyId }) => policyId) } },
            select: { id: true, name: true },
        });
        const policyName = new Map(policies.map(({ id, name }) => [id, name]));
        const stuck = (
            run: { id: string; organizationId: string; computeId: string },
            subjectName: string,
            detail: string,
        ) =>
            ({
                organizationId: run.organizationId,
                kind: "BACKUP_STUCK",
                subjectId: run.id,
                subjectName,
                path: "/backups",
                detail,
                computeId: run.computeId,
            }) satisfies AlertInput;
        await alertService.reconcile("BACKUP_STUCK", [
            ...backups.map((run) =>
                stuck(
                    run,
                    policyName.get(run.policyId) ?? "Backup",
                    `A Backup is still ${run.status === "PENDING" ? "waiting to start" : "running"} long after it should have ended. Fastploy closes it as soon as it can read its Compute: if the Compute is connected, Fastploy keeps retrying and nothing needs fixing on your side.`,
                ),
            ),
            ...restores.map((run) =>
                stuck(
                    run,
                    `Restore of ${run.targetApp?.name ?? "a Backup"}`,
                    "A restore is still open long after it should have ended. Fastploy closes it as soon as it can read its Compute: if the Compute is connected, Fastploy keeps retrying and nothing needs fixing on your side.",
                ),
            ),
        ]);
    }

    async checkSystemUpdates(): Promise<void> {
        const latest = await dataAccess.client.systemUpdateRun.groupBy({
            by: ["computeId"],
            where: { state: { in: ["COMPLETED", "FAILED"] } },
            _max: { createdAt: true },
        });
        const failed = await dataAccess.client.systemUpdateRun.findMany({
            where: { state: "FAILED", OR: latestRows(latest, "computeId") },
            select: { computeId: true, lastError: true, compute: { select: { name: true, organizationId: true } } },
        });
        await alertService.reconcile(
            "SYSTEM_UPDATE_FAILED",
            failed.map(({ computeId, lastError, compute }) => ({
                organizationId: compute.organizationId,
                kind: "SYSTEM_UPDATE_FAILED",
                subjectId: computeId,
                subjectName: computeSubjectName(compute.name),
                path: `/compute/${computeId}`,
                detail: `A system update step failed. Fix the cause, then start the update again.${lastError ? `\n${lastError}` : ""}`,
                computeId,
            })),
        );
    }

    /** From the second try on, as a first failure is often a Server that was busy or away; open until one works. */
    async checkFastployUpdates(): Promise<void> {
        const failing = await dataAccess.client.maintenanceRun.findMany({
            where: {
                OR: [
                    { state: "FAILED", attempts: { gte: 2 } },
                    { state: "RUNNING", attempts: { gte: 3 } },
                ],
            },
            orderBy: { createdAt: "desc" },
            distinct: ["computeId"],
            select: {
                computeId: true,
                bundleVersion: true,
                lastError: true,
                compute: { select: { name: true, organizationId: true } },
            },
        });
        await alertService.reconcile(
            "FASTPLOY_UPDATE_FAILED",
            failing.map(({ computeId, bundleVersion, lastError, compute }) => ({
                organizationId: compute.organizationId,
                kind: "FASTPLOY_UPDATE_FAILED",
                subjectId: computeId,
                subjectName: computeSubjectName(compute.name),
                path: `/compute/${computeId}`,
                detail: `A Server could not update to Fastploy ${bundleVersion}. It keeps running the version it has, and Fastploy tries again by itself.${lastError ? `\n${lastError}` : ""}`,
                computeId,
            })),
        );
    }

    async checkCertificates(now = Date.now()): Promise<void> {
        const soon = new Date(now + CERTIFICATE_WARNING_MS);
        const domains = await dataAccess.client.appDomain.findMany({
            where: { OR: [{ certificateFailedAt: { not: null } }, { certificateExpiresAt: { lt: soon } }] },
            select: certificateAppDomainSelect,
        });
        const failing = domains.filter(({ certificateFailedAt }) => certificateFailedAt);
        const expiring = domains.filter(
            ({ certificateExpiresAt }) => certificateExpiresAt && certificateExpiresAt < soon,
        );
        await alertService.reconcile(
            "CERTIFICATE_FAILED",
            failing.map((appDomain) =>
                certificateAlert(appDomain, "CERTIFICATE_FAILED", (subject) =>
                    certificateFailedDetail(appDomain.certificateError, subject),
                ),
            ),
        );
        await alertService.reconcile(
            "CERTIFICATE_EXPIRING",
            expiring.map((appDomain) =>
                certificateAlert(appDomain, "CERTIFICATE_EXPIRING", (subject) =>
                    certificateExpiringDetail(appDomain.certificateError, appDomain.certificateExpiresAt, subject),
                ),
            ),
        );
    }

    /** A Volume's Alert resolves only when its Compute was measured, or when the Volume no longer exists. */
    async checkVolumes(): Promise<void> {
        const organizations = await dataAccess.client.organization.findMany({
            where: { projects: { some: { apps: { some: { appVolumes: { some: {} } } } } } },
            select: { id: true },
        });
        const measured = new Set<string>();
        const problems: AlertInput[] = [];
        for (const { id } of organizations) {
            for (const volume of await this.measureVolumes(id)) {
                measured.add(volume.computeId);
                const ratio = volume.usedBytes / volume.capacityBytes;
                if (ratio > VOLUME_FULL_RATIO) problems.push(volumeAlert(id, volume, ratio));
            }
        }
        const open = await dataAccess.client.alert.findMany({
            where: { kind: "VOLUME_FULL", resolvedAt: null },
            select: { subjectId: true },
        });
        const existing = await dataAccess.client.appVolume.findMany({
            where: { id: { in: open.map(({ subjectId }) => subjectId) } },
            select: { id: true },
        });
        const remaining = new Set(existing.map(({ id }) => id));
        await alertService.reconcile(
            "VOLUME_FULL",
            problems,
            (alert) => measured.has(alert.computeId ?? "") || !remaining.has(alert.subjectId),
        );
        await this.checkVolumeHealth();
    }

    /**
     * Unknown images are quarantined, never deleted. Low on space means less than a quarter of the volume filesystem
     * free.
     */
    async checkVolumeHealth(): Promise<void> {
        const servers = await dataAccess.client.computeNode.findMany({
            where: { storageReport: { not: Prisma.AnyNull } },
            select: {
                id: true,
                name: true,
                computeId: true,
                storageReport: true,
                compute: { select: { name: true, organizationId: true } },
            },
        });
        const problems = servers.flatMap((server) => {
            const report = server.storageReport as StorageReport;
            return report.orphans.length > 0 ? [serverAlert(server, "VOLUME_UNHEALTHY", quarantineWords(report))] : [];
        });
        await alertService.reconcile("VOLUME_UNHEALTHY", problems);
        const low = servers.flatMap((server) => {
            const { filesystem } = server.storageReport as StorageReport;
            return filesystem && filesystem.freeBytes < filesystem.sizeBytes * VOLUME_SPACE_LOW_BELOW
                ? [serverAlert(server, "SERVER_VOLUME_SPACE_LOW", volumeSpaceWords(filesystem))]
                : [];
        });
        await alertService.reconcile("SERVER_VOLUME_SPACE_LOW", low);
    }

    /** A Volume shared into another App is measured once, by its owner. */
    private async measureVolumes(organizationId: string) {
        try {
            const computes = await dataAccess.client.compute.findMany({
                where: { organizationId },
                select: { id: true },
            });
            const used = await usageSamplerService.volumeUsed(computes.map(({ id }) => id));
            const volumes = await volumeService.usageOfOrganization(organizationId, used);
            return volumes.filter(({ isBaseVolume, capacityBytes }) => isBaseVolume && capacityBytes > 0);
        } catch (error) {
            console.warn(`[Alerts] Could not measure the Volumes of Organization ${organizationId}.`, error);
            return [];
        }
    }
}

const alertDetectionService = new AlertDetectionService();
export default alertDetectionService;
