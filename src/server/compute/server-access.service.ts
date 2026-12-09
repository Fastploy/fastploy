import type {
    ServerAccessServer,
    ServerAccessView,
    SshKeyGroup,
    SshKeyRemovalView,
} from "@/shared/model/server-access.model";
import {
    type ServerSecurityReport,
    type ServerSshKey,
    serverSecurityReportZodModel,
} from "@/shared/model/server-security-report.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import type { UserSession } from "@/shared/model/sim-session.model";
import { describeSignIn, shortFingerprint, signInKey } from "@/shared/utils/server-access.utils";
import dataAccess from "../adapters/db.client";
import { signalNodeWork } from "./node-work-signal.utils";
import securityActivityService from "./security-activity.service";
import securityPolicyService from "./security-policy.service";
import { verifyCode } from "./server-terminal.service";

/** The Server is most likely offline. */
export const KEY_REMOVAL_WAIT_MS = 15 * 60_000;
/** Sign-ins and report times both come from the Server's clock; this covers one sign-in written as it reported. */
const REPORT_OVERLAP_MS = 10 * 60_000;
const REMOVALS_SHOWN = 20;

type ReportingNode = { id: string; name: string; computeId: string };

type KeyRemovalRequest = {
    computeId: string;
    nodeId: string;
    account: string;
    fingerprint: string;
    confirmation: string;
    code: string;
    session: UserSession;
    requestHeaders: Headers;
};

class ServerAccessService {
    /**
     * A Server's first report only sets the starting point: sign-ins before Fastploy watched are listed but neither
     * recorded nor alerted.
     */
    async recordSignIns(node: ReportingNode, previous: ServerSecurityReport | null, report: ServerSecurityReport) {
        if (!report.signIns || !previous?.signIns) return;
        const since = previous.collectedAt.getTime() - REPORT_OVERLAP_MS;
        const fresh = report.signIns.entries.filter(({ at }) => at.getTime() > since);
        // At most 50, each its own insert; the dedupe key makes the order irrelevant.
        const recorded = fresh.map((signIn) =>
            securityActivityService.record({
                computeId: node.computeId,
                server: node,
                actor: { type: "SYSTEM" },
                action: "server.sign_in",
                summary: `Sign-in: ${describeSignIn(signIn)}`,
                details: {
                    account: signIn.account,
                    source: signIn.source,
                    method: signIn.method,
                    keyFingerprint: signIn.keyFingerprint,
                    identity: signIn.identity,
                },
                at: signIn.at,
                dedupeKey: signInKey(node.id, signIn),
            }),
        );
        await Promise.all(recorded);
    }

    async getView(computeId: string): Promise<ServerAccessView> {
        const [nodes, removals] = await Promise.all([
            dataAccess.client.computeNode.findMany({
                where: { computeId, status: { in: ["ACTIVE", "OFFLINE"] } },
                select: { id: true, name: true, securityReport: { select: { facts: true } } },
                orderBy: { name: "asc" },
            }),
            this.listRemovals(computeId),
        ]);
        const reports = nodes.map((node) => ({
            node,
            report: node.securityReport ? serverSecurityReportZodModel.parse(node.securityReport.facts) : null,
        }));
        return {
            servers: reports.map(({ node, report }) => serverView(node, report)),
            keys: groupKeys(reports.map(({ node, report }) => ({ node, keys: report?.sshKeys?.keys ?? [] }))),
            removals,
        };
    }

    /** Refuses to remove the account's last key while OpenSSH is the only way in. */
    async requestKeyRemoval(request: KeyRemovalRequest) {
        const node = await dataAccess.client.computeNode.findFirst({
            where: { id: request.nodeId, computeId: request.computeId, status: { in: ["ACTIVE", "OFFLINE"] } },
            select: { id: true, name: true, securityReport: { select: { facts: true } } },
        });
        if (!node) throw new ServiceException("That Server is not part of this Compute.");
        if (request.confirmation.trim() !== request.account) {
            throw new ServiceException(`Type ${request.account} to confirm.`);
        }
        const report = node.securityReport ? serverSecurityReportZodModel.parse(node.securityReport.facts) : null;
        if (!report?.sshKeys) {
            throw new ServiceException("Update the Server Agent to remove SSH keys from Fastploy.");
        }
        const keys = report.sshKeys.keys.filter(({ account }) => account === request.account);
        if (!keys.some(({ fingerprint }) => fingerprint === request.fingerprint)) {
            throw new ServiceException("That key is not on the Server any more. Check again for the current keys.");
        }
        const { terminalEnabled } = await securityPolicyService.getPolicy(request.computeId);
        const lockout = lockoutReason(report, request.account, keys, request.fingerprint, terminalEnabled);
        if (lockout) throw new ServiceException(lockout);
        const waiting = await dataAccess.client.sshKeyRemoval.findFirst({
            where: { nodeId: node.id, state: "PENDING" },
            select: { id: true },
        });
        if (waiting) throw new ServiceException("Another key removal is waiting for this Server.");
        await verifyCode(request.session, request.code, request.requestHeaders, node.id);
        const removal = await dataAccess.client.sshKeyRemoval.create({
            data: {
                nodeId: node.id,
                account: request.account,
                fingerprint: request.fingerprint,
                requestedByEmail: request.session.email,
            },
            select: { id: true },
        });
        signalNodeWork(node.id);
        return { removalId: removal.id, server: { id: node.id, name: node.name } };
    }

    async pendingFor(nodeId: string) {
        return dataAccess.client.sshKeyRemoval.findFirst({
            where: { nodeId, state: "PENDING", createdAt: { gt: new Date(Date.now() - KEY_REMOVAL_WAIT_MS) } },
            orderBy: { createdAt: "asc" },
            select: { id: true, account: true, fingerprint: true },
        });
    }

    async recordRemovalFor(
        node: ReportingNode,
        result: { id: string; state: "SUCCEEDED" | "FAILED"; removed: number; error?: string },
    ): Promise<boolean> {
        const removal = await dataAccess.client.sshKeyRemoval.findFirst({
            where: { id: result.id, nodeId: node.id, state: { in: ["PENDING", "EXPIRED"] } },
            select: { id: true, account: true, fingerprint: true },
        });
        if (!removal) return false;
        const error = result.state === "FAILED" ? result.error || "The key could not be removed." : null;
        // Taken once: a result told twice at once records one outcome and one activity.
        const { count } = await dataAccess.client.sshKeyRemoval.updateMany({
            where: { id: removal.id, state: { in: ["PENDING", "EXPIRED"] } },
            data: { state: result.state, removed: result.removed, error, finishedAt: new Date() },
        });
        if (count === 0) return false;
        const key = `${removal.account}'s key ${shortFingerprint(removal.fingerprint)}`;
        await securityActivityService.record({
            computeId: node.computeId,
            server: node,
            actor: { type: "SYSTEM" },
            action: result.state === "SUCCEEDED" ? "server.ssh_key.removed" : "server.ssh_key.remove_failed",
            summary: error ? `Could not remove ${key}: ${error}` : `Removed ${key}`,
            details: { removalId: removal.id, account: removal.account, fingerprint: removal.fingerprint, error },
        });
        return true;
    }

    async expireRemovals(now = new Date()) {
        const expired = await dataAccess.client.sshKeyRemoval.findMany({
            where: { state: "PENDING", createdAt: { lte: new Date(now.getTime() - KEY_REMOVAL_WAIT_MS) } },
            select: {
                id: true,
                account: true,
                fingerprint: true,
                node: { select: { id: true, name: true, computeId: true } },
            },
        });
        const error =
            "The Server did not pick this up within 15 minutes, most likely because it was offline. Nothing was removed; ask again once it is online.";
        const expire = async (removal: (typeof expired)[number]) => {
            const { count } = await dataAccess.client.sshKeyRemoval.updateMany({
                where: { id: removal.id, state: "PENDING" },
                data: { state: "EXPIRED", error, finishedAt: now },
            });
            if (count === 0) return;
            await securityActivityService.record({
                computeId: removal.node.computeId,
                server: removal.node,
                actor: { type: "SYSTEM" },
                action: "server.ssh_key.remove_expired",
                summary: `Gave up removing ${removal.account}'s key ${shortFingerprint(removal.fingerprint)}: the Server did not pick it up`,
                details: { removalId: removal.id, account: removal.account, fingerprint: removal.fingerprint },
            });
        };
        await Promise.all(expired.map(expire));
    }

    private async listRemovals(computeId: string): Promise<SshKeyRemovalView[]> {
        const rows = await dataAccess.client.sshKeyRemoval.findMany({
            where: { node: { computeId } },
            orderBy: { createdAt: "desc" },
            take: REMOVALS_SHOWN,
            select: {
                id: true,
                account: true,
                fingerprint: true,
                state: true,
                error: true,
                requestedByEmail: true,
                createdAt: true,
                node: { select: { name: true } },
            },
        });
        return rows.map(({ node, createdAt, state, ...row }) => ({
            ...row,
            serverName: node.name,
            state: state as SshKeyRemovalView["state"],
            createdAt: createdAt.toISOString(),
        }));
    }
}

function serverView(node: { id: string; name: string }, report: ServerSecurityReport | null): ServerAccessServer {
    const base = {
        nodeId: node.id,
        name: node.name,
        signIns: [],
        signInGap: null,
        malformedKeyLines: 0,
        keysTruncated: false,
    };
    if (!report) return { ...base, status: "WAITING" };
    if (!report.signIns || !report.sshKeys) return { ...base, status: "UPDATE_AGENT" };
    return {
        ...base,
        status: "REPORTED",
        signIns: report.signIns.entries,
        signInGap: signInGap(report.signIns),
        malformedKeyLines: report.sshKeys.malformedLines,
        keysTruncated: report.sshKeys.truncated,
    };
}

function signInGap({ wtmp, journal, journalPersistent }: NonNullable<ServerSecurityReport["signIns"]>) {
    if (!journal) return "The journal could not be read, so sign-ins show without how they were made.";
    if (!journalPersistent && !wtmp)
        return "This Server keeps its journal only until it restarts, so older sign-ins are missing.";
    if (!journalPersistent)
        return "This Server keeps its journal only until it restarts: older sign-ins show without how they were made.";
    return null;
}

function groupKeys(servers: { node: { id: string; name: string }; keys: ServerSshKey[] }[]): SshKeyGroup[] {
    const groups = new Map<string, SshKeyGroup>();
    for (const { node, keys } of servers) {
        for (const key of keys) {
            const group = groups.get(key.fingerprint) ?? {
                fingerprint: key.fingerprint,
                type: key.type,
                comments: [],
                uses: [],
            };
            if (key.comment && !group.comments.includes(key.comment)) group.comments.push(key.comment);
            group.uses.push({
                nodeId: node.id,
                serverName: node.name,
                account: key.account,
                file: key.file,
                from: key.from,
                command: key.command,
            });
            groups.set(key.fingerprint, group);
        }
    }
    // Keys on the most Servers first: one shared everywhere matters most.
    return [...groups.values()].sort(
        (a, b) => b.uses.length - a.uses.length || a.fingerprint.localeCompare(b.fingerprint),
    );
}

/** Tailscale SSH does not count: Fastploy cannot see whether the tailnet's policy lets anyone in. */
function lockoutReason(
    report: ServerSecurityReport,
    account: string,
    keys: ServerSshKey[],
    fingerprint: string,
    terminalEnabled: boolean,
) {
    const lastKey = keys.every((key) => key.fingerprint === fingerprint);
    const passwordSignIn =
        report.ssh.passwordAuthentication === "yes" &&
        report.accounts.passwordAccounts.includes(account) &&
        (account !== "root" || report.ssh.permitRootLogin === "yes");
    if (!lastKey || !report.ssh.active || passwordSignIn || terminalEnabled) return null;
    return `This is ${account}'s last SSH key, and OpenSSH is the only way in: ${account} cannot sign in with a password and the Server terminal is off. Add another key or turn on the Server terminal first.`;
}

const serverAccessService = new ServerAccessService();
export default serverAccessService;
