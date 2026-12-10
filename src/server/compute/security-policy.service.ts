import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import {
    type ComputeLockdownView,
    type FirewallRuleFormModel,
    type FirewallRuleView,
    firewallRuleFormZodModel,
    KEEP_OPEN_MS,
    type Lockdown,
    lockdownZodModel,
    parsePorts,
    type ServerLockdownStatus,
} from "@/shared/model/compute-lockdown.model";
import { type PublicDatabasePort, publicDatabasePorts } from "@/shared/model/public-database.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import dataAccess from "../adapters/db.client";
import { signalNodeWork } from "./node-work-signal.utils";
import { ownAddresses, withOwnAddresses } from "./own-addresses.utils";
import { privateNetworkPort } from "./private-network.utils";
import securityActivityService from "./security-activity.service";
import { agentSupportsBlocking, agentSupportsSecurity } from "./security-agent.utils";
import serverActivationService from "./server-activation.service";
import trafficBlockingService, { type DesiredBlocking } from "./traffic-blocking.service";

type DesiredRule = { protocol: "tcp" | "udp"; portStart: number; portEnd: number; source: string };

type DesiredSecurityState = {
    revision: string;
    lockdown: Lockdown;
    trustedInterfaces: string[];
    rules: DesiredRule[];
    automaticUpdates: boolean;
    blocking: DesiredBlocking;
};

/** The Agent accepts up to 512. */
const MAX_RULES = 200;

const nodeSelect = {
    id: true,
    name: true,
    computeId: true,
    networkInterface: true,
    agentVersion: true,
    securityAppliedRevision: true,
    securityAppliedAt: true,
    securityFailedRevision: true,
    securityFailedAt: true,
    securityApplyError: true,
    sshPasswordKept: true,
    compute: { select: { generation: true } },
} satisfies Prisma.ComputeNodeSelect;

type PolicyNode = Prisma.ComputeNodeGetPayload<{ select: typeof nodeSelect }>;

const policySelect = {
    lockdown: true,
    reappliedAt: true,
    automaticSecurityUpdates: true,
    automaticRestarts: true,
    monthlyUpdates: true,
    restartDay: true,
    restartHour: true,
    timeZone: true,
    restartNoticeSentFor: true,
    terminalEnabled: true,
} satisfies Prisma.ComputeSecurityPolicySelect;

type SecurityPolicy = Omit<Prisma.ComputeSecurityPolicyGetPayload<{ select: typeof policySelect }>, "lockdown"> & {
    lockdown: Lockdown;
};

type ComputeSecurityInputs = {
    policy: SecurityPolicy;
    rules: {
        id: string;
        nodeId: string | null;
        protocol: string;
        portStart: number;
        portEnd: number;
        source: string | null;
        description: string;
        expiresAt: Date | null;
        node: { name: string } | null;
    }[];
    exposures: {
        id: string;
        protocol: string;
        publicPort: number;
        app: { name: string; allowedAddresses: string[] };
    }[];
    databasePorts: PublicDatabasePort[];
    blocking: { blocking: DesiredBlocking; webSources: string[] | null };
    own: string[];
};

class SecurityPolicyService {
    /** The first read creates the Standard default. */
    async getPolicy(computeId: string): Promise<SecurityPolicy> {
        const existing = await dataAccess.client.computeSecurityPolicy.findUnique({
            where: { computeId },
            select: policySelect,
        });
        if (existing) return { ...existing, lockdown: lockdownZodModel.parse(existing.lockdown) };
        // Two Servers can ask at once.
        await dataAccess.client.computeSecurityPolicy.createMany({ data: [{ computeId }], skipDuplicates: true });
        return this.getPolicy(computeId);
    }

    async desiredStateFor(nodeId: string): Promise<DesiredSecurityState | undefined> {
        const node = await dataAccess.client.computeNode.findUnique({ where: { id: nodeId }, select: nodeSelect });
        if (!node) return undefined;
        return desiredState(node, await this.inputs(node.computeId));
    }

    async setLockdown(computeId: string, lockdown: Lockdown) {
        await this.getPolicy(computeId);
        await dataAccess.client.computeSecurityPolicy.update({
            where: { computeId },
            data: { lockdown: lockdownZodModel.parse(lockdown) },
        });
        await signalCompute(computeId);
    }

    async reapply(computeId: string) {
        await this.getPolicy(computeId);
        await dataAccess.client.computeSecurityPolicy.update({
            where: { computeId },
            data: { reappliedAt: new Date() },
        });
        await signalCompute(computeId);
    }

    async addRule(computeId: string, input: FirewallRuleFormModel) {
        const rule = firewallRuleFormZodModel.parse(input);
        const [portStart, portEnd] = parsePorts(rule.ports) as [number, number];
        const nodeId = rule.nodeId || null;
        if (nodeId) {
            const node = await dataAccess.client.computeNode.findFirst({
                where: { id: nodeId, computeId, status: "ACTIVE" },
                select: { id: true },
            });
            if (!node) throw new ServiceException("That Server is not part of this Compute.");
        }
        await this.getPolicy(computeId);
        const now = new Date();
        const existing = await dataAccess.client.computeFirewallRule.findMany({
            where: { computeId, ...openAt(now) },
            select: { protocol: true, portStart: true, portEnd: true, source: true, nodeId: true },
        });
        if (existing.length >= MAX_RULES) {
            throw new ServiceException(`A Compute can have up to ${MAX_RULES} firewall rules.`);
        }
        const source = rule.source || null;
        const keepOpenMs = KEEP_OPEN_MS[rule.keepOpen];
        const expiresAt = keepOpenMs === null ? null : new Date(now.getTime() + keepOpenMs);
        const values = { protocol: rule.protocol, portStart, portEnd, source, nodeId };
        const same = (other: (typeof existing)[number]) =>
            other.protocol === values.protocol &&
            other.portStart === portStart &&
            other.portEnd === portEnd &&
            other.source === source &&
            other.nodeId === nodeId;
        if (existing.some(same)) throw new ServiceException("This rule already exists.");
        await dataAccess.client.computeFirewallRule.create({
            data: { computeId, ...values, description: rule.description ?? "", expiresAt },
        });
        await signalCompute(computeId);
        return { expiresAt };
    }

    async deleteRule(computeId: string, ruleId: string) {
        const rule = await dataAccess.client.computeFirewallRule
            .delete({
                where: { id: ruleId, computeId },
                select: {
                    protocol: true,
                    portStart: true,
                    portEnd: true,
                    source: true,
                    description: true,
                    expiresAt: true,
                    node: { select: { id: true, name: true } },
                },
            })
            .catch((error: unknown) => {
                // P2025: no rule with this ID on this Compute, or someone else deleted it first.
                if ((error as { code?: string }).code === "P2025") return null;
                throw error;
            });
        if (!rule) throw new ServiceException("Firewall rule not found.");
        await signalCompute(computeId);
        return rule;
    }

    /**
     * Servers stop applying a rule the moment it closes, since the desired state leaves it out; this tidies up and
     * hurries them along.
     */
    async deleteExpiredRules(now = new Date()) {
        const expired = await dataAccess.client.computeFirewallRule.findMany({
            where: { expiresAt: { lte: now } },
            select: {
                id: true,
                computeId: true,
                protocol: true,
                portStart: true,
                portEnd: true,
                source: true,
                expiresAt: true,
            },
        });
        if (expired.length === 0) return;
        await dataAccess.client.computeFirewallRule.deleteMany({ where: { id: { in: expired.map(({ id }) => id) } } });
        await Promise.all(expired.map(recordClosed));
        await Promise.all([...new Set(expired.map(({ computeId }) => computeId))].map(signalCompute));
    }

    /**
     * A revision that failed is kept apart from the applied one, which the Server may still hold, so it goes out again
     * until it is applied.
     */
    async recordResultFor(nodeId: string, result: { revision: string; error?: string; sshPasswordKept?: boolean }) {
        const now = new Date();
        const outcome = result.error
            ? { securityFailedRevision: result.revision, securityFailedAt: now, securityApplyError: result.error }
            : {
                  securityAppliedRevision: result.revision,
                  securityAppliedAt: now,
                  securityFailedRevision: null,
                  securityFailedAt: null,
                  securityApplyError: null,
              };
        await dataAccess.client.computeNode.update({
            where: { id: nodeId },
            data: {
                ...outcome,
                ...(result.sshPasswordKept === undefined ? {} : { sshPasswordKept: result.sshPasswordKept }),
                // The firewall just changed, so the last report and outside scan no longer hold: check again.
                securityCheckRequestedAt: now,
            },
        });
        await serverActivationService.activate(nodeId);
    }

    async getView(computeId: string): Promise<ComputeLockdownView> {
        const [inputs, nodes, compute] = await Promise.all([
            this.inputs(computeId),
            dataAccess.client.computeNode.findMany({
                where: { computeId, status: "ACTIVE" },
                select: nodeSelect,
                orderBy: { name: "asc" },
            }),
            dataAccess.client.compute.findUniqueOrThrow({
                where: { id: computeId },
                select: { generation: true },
            }),
        ]);
        return {
            lockdown: inputs.policy.lockdown,
            servers: nodes.map((node) => serverStatus(node, desiredState(node, inputs))),
            rules: ruleViews(inputs, privateNetworkPort(compute)),
            serverOptions: nodes.map(({ id, name }) => ({ id, name })),
        };
    }

    private async inputs(computeId: string): Promise<ComputeSecurityInputs> {
        const [{ policy, rules }, exposures, publicDatabases, blocking, own] = await Promise.all([
            this.getPolicy(computeId).then(async (policy) => ({
                policy,
                // A temporary rule leaves the desired state the moment it closes, before the cleanup deletes it.
                rules: await dataAccess.client.computeFirewallRule.findMany({
                    where: { computeId, ...openAt(new Date()) },
                    select: {
                        id: true,
                        nodeId: true,
                        protocol: true,
                        portStart: true,
                        portEnd: true,
                        source: true,
                        description: true,
                        expiresAt: true,
                        node: { select: { name: true } },
                    },
                    orderBy: [{ portStart: "asc" }, { createdAt: "asc" }],
                }),
            })),
            dataAccess.client.appPublicPort.findMany({
                where: { computeId },
                select: {
                    id: true,
                    protocol: true,
                    publicPort: true,
                    app: { select: { name: true, allowedAddresses: true } },
                },
                orderBy: { publicPort: "asc" },
            }),
            dataAccess.client.app.findMany({
                where: { environment: { computeId }, publicDomain: { not: null } },
                select: {
                    name: true,
                    appType: true,
                    connectionPooling: true,
                    environment: { select: { name: true } },
                    publicPorts: { select: { publicPort: true } },
                },
            }),
            trafficBlockingService.desiredFor(computeId),
            ownAddresses(computeId),
        ]);
        return { policy, rules, exposures, databasePorts: publicDatabasePorts(publicDatabases), blocking, own };
    }
}

function desiredState(
    node: Pick<PolicyNode, "id" | "networkInterface" | "compute">,
    { policy, rules, exposures, databasePorts, blocking, own }: ComputeSecurityInputs,
): DesiredSecurityState {
    const rule = (protocol: string, portStart: number, portEnd = portStart, source: string | null = null) => ({
        protocol: protocol.toLowerCase() as "tcp" | "udp",
        portStart,
        portEnd,
        source: source ?? "",
    });
    const networkPort = privateNetworkPort(node.compute);
    const privateNetwork = networkPort ? [rule("UDP", networkPort)] : [];
    const state = {
        lockdown: policy.lockdown,
        automaticUpdates: policy.automaticSecurityUpdates,
        trustedInterfaces: [node.networkInterface].filter((name) => name !== null),
        blocking: blocking.blocking,
        rules: uniqueRules([
            ...(blocking.webSources ?? [null]).flatMap((source) => [
                rule("TCP", 80, 80, source),
                rule("TCP", 443, 443, source),
            ]),
            ...privateNetwork,
            ...exposures.flatMap(({ protocol, publicPort, app }) =>
                (app.allowedAddresses.length ? withOwnAddresses(app.allowedAddresses, own) : [null]).map((source) =>
                    rule(protocol, publicPort, publicPort, source),
                ),
            ),
            // MySQL's and MariaDB's own ports are App public ports, opened above.
            ...databasePorts.filter(({ exposure }) => !exposure).map(({ port }) => rule("TCP", port)),
            ...rules
                .filter((custom) => custom.nodeId === null || custom.nodeId === node.id)
                .map((custom) => rule(custom.protocol, custom.portStart, custom.portEnd, custom.source)),
        ]),
    };
    const revision = createHash("sha256")
        .update(JSON.stringify({ ...state, reappliedAt: policy.reappliedAt.toISOString() }))
        .digest("hex");
    return { revision, ...state };
}

/**
 * TCP and UDP of one number stay two rules. Every long poll builds the state, which can hold about 3,000 rules, so this
 * is one pass.
 */
function uniqueRules(rules: DesiredRule[]): DesiredRule[] {
    const seen = new Set<string>();
    return rules.filter(({ protocol, portStart, portEnd, source }) => {
        const key = `${protocol}/${portStart}-${portEnd}/${source}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
    });
}

function serverStatus(node: PolicyNode, desired: DesiredSecurityState): ServerLockdownStatus {
    const applied = node.securityAppliedRevision === desired.revision;
    const failed = !applied && node.securityFailedRevision === desired.revision;
    const at = failed ? node.securityFailedAt : node.securityAppliedAt;
    const blocks = desired.blocking.addresses.length > 0 || desired.blocking.countries.length > 0;
    const status =
        !agentSupportsSecurity(node.agentVersion) || (blocks && !agentSupportsBlocking(node.agentVersion))
            ? "UPDATE_AGENT"
            : applied
              ? "APPLIED"
              : failed
                ? "FAILED"
                : "APPLYING";
    return {
        nodeId: node.id,
        name: node.name,
        status,
        at: at?.toISOString() ?? null,
        error: failed ? node.securityApplyError : null,
        sshPasswordKept: node.sshPasswordKept,
    };
}

function firstExposureByPort(exposures: ComputeSecurityInputs["exposures"]) {
    const byPort = new Map<string, ComputeSecurityInputs["exposures"][number]>();
    for (const exposure of exposures) {
        const key = `${exposure.protocol}/${exposure.publicPort}`;
        if (!byPort.has(key)) byPort.set(key, exposure);
    }
    return byPort;
}

function ruleViews(
    { rules, exposures, databasePorts, blocking }: ComputeSecurityInputs,
    networkPort: number | null,
): FirewallRuleView[] {
    const locked = (
        id: string,
        label: string,
        protocols: string,
        ports: string,
        source?: string,
    ): FirewallRuleView => ({
        id,
        locked: true,
        label,
        protocols,
        ports,
        source: source || null,
        nodeId: null,
        serverName: null,
        expiresAt: null,
    });
    // A Compute can expose every port of its range, so each is looked up once rather than searched for.
    const exposureByPort = firstExposureByPort(exposures);
    const allowedOn = (port: number, protocol = "TCP") =>
        exposureByPort.get(`${protocol}/${port}`)?.app.allowedAddresses.join(", ");
    const databasePortNumbers = new Set(databasePorts.map(({ port }) => port));
    const databasePort = (exposure: (typeof exposures)[number]) =>
        exposure.protocol === "TCP" && databasePortNumbers.has(exposure.publicPort);
    return [
        { ...locked("web-traffic", "Web traffic", "TCP", "80, 443"), source: blocking.webSources && "Cloudflare" },
        ...(networkPort ? [locked("private-network", "Private network", "UDP", String(networkPort))] : []),
        ...exposures
            .filter((exposure) => !databasePort(exposure))
            .map((exposure) =>
                locked(
                    `exposure-${exposure.id}`,
                    `${exposure.app.name} · App public port`,
                    exposure.protocol,
                    String(exposure.publicPort),
                    allowedOn(exposure.publicPort, exposure.protocol),
                ),
            ),
        ...databasePorts.map(({ port, label, databases }) =>
            locked(`database-${port}`, `${label} · ${databases.join(", ")}`, "TCP", String(port), allowedOn(port)),
        ),
        ...rules.map((rule) => ({
            id: rule.id,
            locked: false,
            label: rule.description || "Custom rule",
            protocols: rule.protocol,
            ports: rule.portStart === rule.portEnd ? String(rule.portStart) : `${rule.portStart}-${rule.portEnd}`,
            source: rule.source,
            nodeId: rule.nodeId,
            serverName: rule.node?.name ?? null,
            expiresAt: rule.expiresAt?.toISOString() ?? null,
        })),
    ];
}

export function openAt(now: Date) {
    return { OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] };
}

export async function signalCompute(computeId: string) {
    const nodes = await dataAccess.client.computeNode.findMany({
        where: { computeId, status: "ACTIVE" },
        select: { id: true },
    });
    for (const { id } of nodes) signalNodeWork(id);
}

function recordClosed(rule: {
    id: string;
    computeId: string;
    protocol: string;
    portStart: number;
    portEnd: number;
    source: string | null;
    expiresAt: Date | null;
}) {
    const ports = rule.portStart === rule.portEnd ? `${rule.portStart}` : `${rule.portStart}-${rule.portEnd}`;
    return securityActivityService.record({
        computeId: rule.computeId,
        actor: { type: "SYSTEM" },
        action: "security.firewall.expire",
        summary: `Closed the temporary firewall rule ${rule.protocol} ${ports} ${rule.source ? `to ${rule.source}` : "to anyone"}`,
        details: {
            ruleId: rule.id,
            protocol: rule.protocol,
            portStart: rule.portStart,
            portEnd: rule.portEnd,
            source: rule.source,
            expiresAt: rule.expiresAt,
        },
    });
}

const securityPolicyService = new SecurityPolicyService();
export default securityPolicyService;
