import type { Prisma } from "@prisma/client";
import type { ServerInstallState } from "@/shared/agent-protocol/v1/enroll";
import { type Lockdown, lockdownZodModel } from "@/shared/model/compute-lockdown.model";
import { type PublicDatabasePort, publicDatabasePorts } from "@/shared/model/public-database.model";
import type {
    ComputeSecurityView,
    ServerSecuritySummary,
    ServerSecurityView,
    ServerSshState,
} from "@/shared/model/server-security.model";
import { type ServerSecurityReport, serverSecurityReportZodModel } from "@/shared/model/server-security-report.model";
import { describeWindow } from "@/shared/utils/restart-window.utils";
import {
    EXPECTED_PUBLIC_TCP_PORTS,
    findSecurityIssues,
    hasFirewall,
    type SecurityFinding,
    securityScore,
    securityState,
} from "@/shared/utils/server-security-findings.utils";
import dataAccess from "../adapters/db.client";
import { liveChanges } from "../utils/live-changes.utils";
import { failedKernelsByCompute } from "./failed-kernel.utils";
import { signalNodeWork } from "./node-work-signal.utils";
import { privateNetworkPort } from "./private-network.utils";
import { scannedAddress } from "./scanned-address.utils";
import { agentSupportsSecurity } from "./security-agent.utils";
import { openAt } from "./security-policy.service";
import serverAccessService from "./server-access.service";
import serverActivationService from "./server-activation.service";
import { FIREWALL_EVIDENCE, firewallGone, firewallWorks } from "./server-firewall.utils";
import serverInstallProgressService from "./server-install-progress.service";
import trafficBlockingService from "./traffic-blocking.service";

/** An offline Server must not keep the page refreshing. */
const CHECK_TIMEOUT_MS = 3 * 60_000;

const serverSelect = {
    id: true,
    name: true,
    status: true,
    enrollmentTokenId: true,
    computeId: true,
    reachability: true,
    observedPublicIpv4: true,
    agentVersion: true,
    securityCheckRequestedAt: true,
    ...FIREWALL_EVIDENCE,
    sshPasswordKept: true,
    unbootableKernel: true,
    securityReport: { select: { facts: true, collectedAt: true, receivedAt: true, securityUpdatesSince: true } },
    exposureScan: {
        select: { openTcpPorts: true, intendedOpenTcpPorts: true, blockedTcpPorts: true, scannedAt: true },
    },
} satisfies Prisma.ComputeNodeSelect;

type SecurityServerRow = Prisma.ComputeNodeGetPayload<{ select: typeof serverSelect }>;

type SecurityContext = {
    lockdown: Lockdown;
    /** Listens on every address on purpose. */
    privateNetworkUdpPort: number | null;
    automaticSecurityUpdates: boolean;
    restartWindow: string | null;
    failedKernels: ReadonlyMap<string, string>;
    /** `servers` is the Servers it answers on, when it keeps the client's address; every Server otherwise. */
    exposures: { port: number; appName: string; servers: string[] | null }[];
    /** Web traffic is open only to Cloudflare, so the outside scan finding it closed is expected. */
    cloudflareOnly: boolean;
    openRules: { nodeId: string | null; portStart: number; portEnd: number; description: string }[];
    databasePorts: PublicDatabasePort[];
};

class ServerSecurityService {
    async intendedTcpPorts(nodeId: string, computeId: string): Promise<[number, number][]> {
        const contexts = await securityContexts([computeId]);
        return openPortPurposes(nodeId, contexts(computeId)).map(({ ports }) => ports);
    }

    /** A rule's port answers only when a program listens on it. */
    async servedTcpPorts(nodeId: string, computeId: string): Promise<[number, number][]> {
        const contexts = await securityContexts([computeId]);
        return openPortPurposes(nodeId, contexts(computeId))
            .filter(({ rule }) => !rule)
            .map(({ ports }) => ports);
    }

    async storeReport(node: { id: string; name: string; computeId: string }, report: ServerSecurityReport) {
        const previous = await dataAccess.client.serverSecurityReport.findUnique({
            where: { nodeId: node.id },
            select: { securityUpdatesSince: true, facts: true },
        });
        const now = new Date();
        const securityUpdatesSince =
            report.updates.securityCount === 0 ? null : (previous?.securityUpdatesSince ?? now);
        const values = {
            facts: report as unknown as Prisma.InputJsonValue,
            collectedAt: report.collectedAt,
            receivedAt: now,
            securityUpdatesSince,
        };
        await dataAccess.client.serverSecurityReport.upsert({
            where: { nodeId: node.id },
            create: { nodeId: node.id, ...values },
            update: values,
        });
        const before = previous ? serverSecurityReportZodModel.safeParse(previous.facts) : undefined;
        await serverAccessService.recordSignIns(node, before?.success ? before.data : null, report);
        await trafficBlockingService.recordDrops(node.computeId, report.firewall.blockedDrops, now);
        await this.actOnFirewall(node.id, now);
        liveChanges.publish({ topic: "compute", id: node.computeId });
    }

    /** A new Server may take Apps, and one whose applied firewall is gone gets it again. */
    private async actOnFirewall(nodeId: string, now: Date) {
        await serverActivationService.activate(nodeId);
        const server = await dataAccess.client.computeNode.findUnique({
            where: { id: nodeId },
            select: FIREWALL_EVIDENCE,
        });
        if (!server || !firewallGone(server, now)) return;
        await dataAccess.client.computeNode.update({
            where: { id: nodeId },
            data: { securityAppliedRevision: null },
        });
        signalNodeWork(nodeId);
    }

    async requestCheck(computeId: string) {
        const nodes = await dataAccess.client.computeNode.findMany({
            where: { computeId, status: "ACTIVE" },
            select: { id: true },
        });
        await dataAccess.client.computeNode.updateMany({
            where: { id: { in: nodes.map(({ id }) => id) } },
            data: { securityCheckRequestedAt: new Date() },
        });
        for (const { id } of nodes) signalNodeWork(id);
    }

    /** Null findings for a Server whose stored report can't be read: nothing says its problems are gone. */
    async findingsForActiveServers(now = new Date()) {
        const rows = await dataAccess.client.computeNode.findMany({
            where: {
                status: "ACTIVE",
                OR: [{ securityReport: { isNot: null } }, { securityApplyError: { not: null } }],
                compute: { status: { not: "DECOMMISSIONING" } },
            },
            select: {
                ...serverSelect,
                compute: { select: { name: true, organizationId: true, ...FIREWALL_EVIDENCE.compute.select } },
            },
        });
        const contexts = await securityContexts(rows.map((row) => row.computeId));
        const findingsOf = (row: (typeof rows)[number]) => {
            try {
                return serverView(row, contexts(row.computeId), now).findings;
            } catch (error) {
                console.error(`[Security] The security report of Server ${row.id} can't be read.`, error);
                return null;
            }
        };
        return rows.map((row) => ({
            id: row.id,
            name: row.name,
            computeId: row.computeId,
            computeName: row.compute.name,
            organizationId: row.compute.organizationId,
            findings: findingsOf(row),
        }));
    }

    async getComputeSecurity(computeId: string, now = new Date()): Promise<ComputeSecurityView> {
        const [rows, contexts] = await Promise.all([
            dataAccess.client.computeNode.findMany({
                where: { computeId, status: { in: ["ENROLLING", "ACTIVE", "OFFLINE"] } },
                select: serverSelect,
                orderBy: { name: "asc" },
            }),
            securityContexts([computeId]),
        ]);
        const installs = await serverInstallProgressService.unfinishedInstalls(rows, now);
        const servers = rows.map((row) => ({
            ...serverView(row, contexts(computeId), now),
            ...notInstalled(installs.get(row.id)),
        }));
        const known = servers.filter((server) => server.status === "REPORTED" || server.findings.length > 0);
        const findings = known.flatMap((server) => server.findings);
        return {
            servers,
            score: known.length > 0 ? Math.min(...known.map((server) => server.score)) : null,
            state: known.length > 0 ? securityState(findings) : null,
            counts: countBySeverity(findings),
        };
    }
}

async function securityContexts(computeIds: string[]) {
    const ids = [...new Set(computeIds)];
    const [computes, policies, exposures, rules, databases, cloudflareOnly, failedKernels] = await Promise.all([
        dataAccess.client.compute.findMany({
            where: { id: { in: ids } },
            select: { id: true, generation: true },
        }),
        dataAccess.client.computeSecurityPolicy.findMany({
            where: { computeId: { in: ids } },
            select: {
                computeId: true,
                lockdown: true,
                automaticSecurityUpdates: true,
                automaticRestarts: true,
                restartDay: true,
                restartHour: true,
                timeZone: true,
            },
        }),
        dataAccess.client.appPublicPort.findMany({
            where: { computeId: { in: ids }, protocol: "TCP" },
            select: {
                computeId: true,
                publicPort: true,
                keepClientAddress: true,
                app: {
                    select: {
                        name: true,
                        allowedAddresses: true,
                        replicaRows: {
                            where: { role: "APP", ready: true, desiredState: "RUN" },
                            select: { serverId: true },
                        },
                    },
                },
            },
        }),
        dataAccess.client.computeFirewallRule.findMany({
            where: { computeId: { in: ids }, protocol: "TCP", source: null, ...openAt(new Date()) },
            select: { computeId: true, nodeId: true, portStart: true, portEnd: true, description: true },
        }),
        dataAccess.client.app.findMany({
            where: { environment: { computeId: { in: ids } }, publicDomain: { not: null } },
            select: {
                name: true,
                appType: true,
                connectionPooling: true,
                environment: { select: { name: true, computeId: true } },
                publicPorts: { select: { publicPort: true } },
            },
        }),
        dataAccess.client.computeTrafficBlocking.findMany({
            where: { computeId: { in: ids }, cloudflareOnly: true },
            select: { computeId: true },
        }),
        failedKernelsByCompute(ids),
    ]);
    return (computeId: string): SecurityContext => {
        // A Compute that never chose uses the defaults: Standard, automatic updates, restarts Sundays at 03:00 UTC.
        const policy = policies.find((candidate) => candidate.computeId === computeId) ?? DEFAULT_POLICY;
        // While the firewall is on, an App's allowed addresses open its exposures to them alone, not to anyone.
        const restricted = new Set(
            policy.lockdown === "OFF"
                ? []
                : exposures
                      .filter((exposure) => exposure.computeId === computeId && exposure.app.allowedAddresses.length)
                      .map(({ publicPort }) => publicPort),
        );
        const compute = computes.find((candidate) => candidate.id === computeId);
        return {
            lockdown: lockdownZodModel.parse(policy.lockdown),
            privateNetworkUdpPort: compute ? privateNetworkPort(compute) : null,
            cloudflareOnly: cloudflareOnly.some((blocking) => blocking.computeId === computeId),
            automaticSecurityUpdates: policy.automaticSecurityUpdates,
            restartWindow: policy.automaticRestarts
                ? describeWindow({ day: policy.restartDay, hour: policy.restartHour, timeZone: policy.timeZone })
                : null,
            failedKernels: failedKernels(computeId),
            exposures: exposures
                .filter((exposure) => exposure.computeId === computeId && !restricted.has(exposure.publicPort))
                .map(({ publicPort, keepClientAddress, app }) => ({
                    port: publicPort,
                    appName: app.name,
                    servers: keepClientAddress ? app.replicaRows.map(({ serverId }) => serverId) : null,
                })),
            openRules: rules.filter((rule) => rule.computeId === computeId),
            databasePorts: publicDatabasePorts(
                databases.filter((database) => database.environment.computeId === computeId),
            ).filter(({ port }) => !restricted.has(port)),
        };
    };
}

/** Why a Server's restarts skip the kernel that did not boot on it, which keeps a restart from being asked for. */
const UNBOOTABLE_REASON = "It did not boot on this Server.";

const DEFAULT_POLICY = {
    lockdown: "STANDARD",
    automaticSecurityUpdates: true,
    automaticRestarts: true,
    restartDay: 0,
    restartHour: 3,
    timeZone: "UTC",
};

function serverView(row: SecurityServerRow, context: SecurityContext, now: Date): ServerSecurityView {
    const report = row.securityReport ? serverSecurityReportZodModel.parse(row.securityReport.facts) : null;
    const purposes = openPortPurposes(row.id, context);
    const findings = findSecurityIssues({
        report,
        receivedAt: row.securityReport?.receivedAt ?? null,
        securityUpdatesSince: row.securityReport?.securityUpdatesSince ?? null,
        scan: row.exposureScan,
        intendedTcpPorts: purposes.map(({ ports }) => ports),
        lockdown: context.lockdown,
        automaticSecurityUpdates: context.automaticSecurityUpdates,
        restartWindow: context.restartWindow,
        failedKernels: row.unbootableKernel
            ? new Map([...context.failedKernels, [row.unbootableKernel, UNBOOTABLE_REASON]])
            : context.failedKernels,
        privateNetworkUdpPort: context.privateNetworkUdpPort,
        firewallWorks: firewallWorks(row),
        applyError: row.securityApplyError,
        sshPasswordKept: row.sshPasswordKept,
        now,
    });
    return {
        nodeId: row.id,
        name: row.name,
        publicIpv4: scannedAddress(row),
        status: report ? "REPORTED" : agentSupportsSecurity(row.agentVersion) ? "WAITING" : "UPDATE_AGENT",
        install: null,
        receivedAt: row.securityReport?.receivedAt.toISOString() ?? null,
        scannedAt: row.exposureScan?.scannedAt.toISOString() ?? null,
        openTcpPorts: row.exposureScan ? [...row.exposureScan.openTcpPorts].sort((a, b) => a - b) : null,
        ssh: sshState(report, row.sshPasswordKept, findings),
        checking: checkPending(row, now),
        score: securityScore(findings),
        state: securityState(findings),
        findings,
        summary: report ? summarize(report, row.exposureScan?.openTcpPorts ?? [], purposes) : null,
    };
}

/** Its install is what holds the Server up, whatever it reported so far. */
const notInstalled = (install: ServerInstallState | undefined) =>
    install ? { status: "NOT_INSTALLED" as const, install } : {};

function checkPending(row: SecurityServerRow, now: Date) {
    const requested = row.securityCheckRequestedAt;
    if (!requested || now.getTime() - requested.getTime() >= CHECK_TIMEOUT_MS) return false;
    return (
        !row.securityReport ||
        row.securityReport.collectedAt < requested ||
        !row.exposureScan ||
        row.exposureScan.scannedAt < requested
    );
}

/** From a current report only: an out-of-date one may no longer be true. */
function sshState(
    report: ServerSecurityReport | null,
    sshPasswordKept: boolean,
    findings: SecurityFinding[],
): ServerSshState | null {
    if (!report || findings.some((finding) => finding.id === "report-outdated")) return null;
    if (!report.ssh.installed || !report.ssh.active) return "OFF";
    if (report.ssh.passwordAuthentication !== "yes") return "KEYS_ONLY";
    return sshPasswordKept ? "PASSWORDS_KEPT" : "PASSWORDS";
}

type PortPurpose = { ports: [number, number]; purpose: string; rule?: true };

function openPortPurposes(nodeId: string, context: SecurityContext): PortPurpose[] {
    const single = (port: number, purpose: string): PortPurpose => ({ ports: [port, port], purpose });
    const rules = context.lockdown === "OFF" ? [] : context.openRules;
    return [
        ...(context.cloudflareOnly ? [] : EXPECTED_PUBLIC_TCP_PORTS.map((port) => single(port, "Web traffic"))),
        ...context.databasePorts.map(({ port, label, databases }) => single(port, `${label}: ${databases.join(", ")}`)),
        // One that keeps the client's address answers only where a replica runs: elsewhere it stays silent.
        ...context.exposures
            .filter(({ servers }) => !servers || servers.includes(nodeId))
            .map(({ port, appName }) => single(port, `${appName} · App public port`)),
        ...rules
            .filter((rule) => rule.nodeId === null || rule.nodeId === nodeId)
            .map(
                (rule): PortPurpose => ({
                    ports: [rule.portStart, rule.portEnd],
                    purpose: rule.description || "Firewall rule",
                    rule: true,
                }),
            ),
    ];
}

function summarize(
    report: ServerSecurityReport,
    openTcpPorts: number[],
    purposes: PortPurpose[],
): ServerSecuritySummary {
    const publicListeners = new Map<string, ServerSecuritySummary["publicListeners"][number]>();
    for (const listener of report.listening) {
        if (listener.scope !== "public") continue;
        const key = `${listener.protocol}:${listener.port}`;
        const processes = [...new Set([...(publicListeners.get(key)?.processes ?? []), ...listener.processes])];
        publicListeners.set(key, { protocol: listener.protocol, port: listener.port, processes });
    }
    return {
        os: report.os.prettyName || `${report.os.id} ${report.os.versionId}`,
        kernel: report.kernel.running,
        uptimeSeconds: report.uptimeSeconds,
        securityUpdates: report.updates.securityCount,
        otherUpdates: report.updates.otherCount,
        automaticUpdates: report.automaticUpdates.enabled,
        restartRequired: report.restartRequired.required,
        sshActive: report.ssh.installed && report.ssh.active,
        sshPasswordLogin: report.ssh.passwordAuthentication === "yes",
        firewall: hasFirewall(report),
        openTcpPorts: [...openTcpPorts]
            .sort((a, b) => a - b)
            .map((port) => ({
                port,
                purpose: purposes.find(({ ports: [start, end] }) => port >= start && port <= end)?.purpose ?? null,
            })),
        publicListeners: [...publicListeners.values()].sort((a, b) => a.port - b.port),
    };
}

function countBySeverity(findings: SecurityFinding[]) {
    const counts: ComputeSecurityView["counts"] = { critical: 0, high: 0, medium: 0, low: 0 };
    for (const finding of findings) counts[finding.severity]++;
    return counts;
}

const serverSecurityService = new ServerSecurityService();
export default serverSecurityService;
