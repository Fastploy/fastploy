import { Socket } from "node:net";
import { serverSecurityReportZodModel } from "@/shared/model/server-security-report.model";
import { EXPECTED_PUBLIC_TCP_PORTS } from "@/shared/utils/server-security-findings.utils";
import dataAccess from "../adapters/db.client";
import { eachApart } from "../utils/pass.utils";
import { isAgentSilent } from "./agent-liveness.utils";
import { scannedAddress } from "./scanned-address.utils";
import { agentSupportsSecurity } from "./security-agent.utils";
import securityPolicyService from "./security-policy.service";
import serverSecurityService from "./server-security.service";

export const COMMON_TCP_PORTS = [
    21, 22, 23, 25, 53, 110, 111, 135, 139, 143, 389, 445, 465, 587, 631, 636, 873, 993, 995, 1080, 1433, 1521, 1723,
    1883, 2049, 2375, 2376, 2379, 2380, 3000, 3001, 3306, 3389, 4000, 4369, 5000, 5432, 5601, 5672, 5900, 5984, 6000,
    6379, 6443, 7000, 7001, 8000, 8008, 8080, 8081, 8088, 8443, 8888, 9000, 9042, 9090, 9092, 9100, 9200, 9300, 9418,
    9443, 10250, 10255, 11211, 15672, 25565, 27017, 27018, 30100, 50000,
];
export const SCAN_INTERVAL_MS = 6 * 60 * 60 * 1000;
const CONNECT_TIMEOUT_MS = 1_500;
/** A port Fastploy opens that stayed silent is tried once more, slower, so one lost packet raises no finding. */
const RETRY_TIMEOUT_MS = 5_000;
const CONCURRENCY = 24;
/** A pass runs every minute, so a large fleet is spread out rather than scanned at once. */
const SCANS_PER_PASS = 5;

type ScanTarget = { id: string; computeId: string; address: string };

class ExposureScanService {
    async scanDue(now = new Date()) {
        const nodes = await dataAccess.client.computeNode.findMany({
            where: { status: "ACTIVE", reachability: "PUBLIC", observedPublicIpv4: { not: null } },
            select: {
                id: true,
                computeId: true,
                reachability: true,
                observedPublicIpv4: true,
                securityCheckRequestedAt: true,
                exposureScan: { select: { scannedAt: true } },
            },
        });
        const due = nodes
            .flatMap((node) => {
                const address = scannedAddress(node);
                return address && scanDue(node, now) ? [{ ...node, address }] : [];
            })
            .sort((a, b) => (a.exposureScan?.scannedAt.getTime() ?? 0) - (b.exposureScan?.scannedAt.getTime() ?? 0))
            .slice(0, SCANS_PER_PASS);
        await eachApart(
            due,
            SCANS_PER_PASS,
            ({ id }) => `[Security] Server ${id} was not scanned.`,
            ({ id, computeId, address }) => this.scanServer({ id, computeId, address }),
        );
    }

    /**
     * A port changes on the Server only once its Agent applies the new firewall. A scan before that, or across a
     * change, would weigh one firewall's ports against what Fastploy intends for the other, so it is not kept.
     */
    async scanServer(node: ScanTarget) {
        const firewall = await settledFirewall(node.id);
        if (firewall === null) return;
        const [intended, served] = await Promise.all([
            serverSecurityService.intendedTcpPorts(node.id, node.computeId),
            serverSecurityService.servedTcpPorts(node.id, node.computeId),
        ]);
        const covers = (ranges: [number, number][], port: number) =>
            ranges.some(([start, end]) => port >= start && port <= end);
        const isIntended = (port: number) => covers(intended, port);
        const { ports, listeningPorts } = await this.portsToScan(node, intended);
        // Some providers drop the Server's refusal (Hostinger does), so a port nobody serves is as silent as a blocked
        // one. Only a port that should answer can be blocked in front.
        const shouldAnswer = (port: number) => covers(served, port) || listeningPorts.includes(port);
        const { open: openTcpPorts, silent } = await probePorts(node.address, ports);
        // Every port is silent while the Server is down; only a Server that is up tells a firewall in front of it.
        const blockedTcpPorts = firewall.online
            ? (
                  await probePorts(
                      node.address,
                      silent.filter((port) => isIntended(port) && shouldAnswer(port)),
                      RETRY_TIMEOUT_MS,
                  )
              ).silent
            : [];
        if ((await settledFirewall(node.id))?.revision !== firewall.revision) return;
        const values = {
            address: node.address,
            openTcpPorts,
            intendedOpenTcpPorts: openTcpPorts.filter(isIntended),
            blockedTcpPorts,
            scannedPorts: ports.length,
            scannedAt: new Date(),
        };
        await dataAccess.client.serverExposureScan.upsert({
            where: { nodeId: node.id },
            create: { nodeId: node.id, ...values },
            update: values,
        });
    }

    /** A range a rule opens is scanned only where something listens: elsewhere nothing would answer anyway. */
    private async portsToScan(node: ScanTarget, intended: [number, number][]) {
        const [exposures, report] = await Promise.all([
            dataAccess.client.appPublicPort.findMany({
                where: { computeId: node.computeId, protocol: "TCP" },
                select: { publicPort: true },
            }),
            dataAccess.client.serverSecurityReport.findUnique({ where: { nodeId: node.id }, select: { facts: true } }),
        ]);
        const listening = serverSecurityReportZodModel.safeParse(report?.facts);
        const listeningPorts = listening.success
            ? listening.data.listening
                  .filter((listener) => listener.protocol === "tcp" && listener.scope === "public")
                  .map((listener) => listener.port)
            : [];
        const ports = [
            ...new Set([
                ...COMMON_TCP_PORTS,
                ...EXPECTED_PUBLIC_TCP_PORTS,
                ...intended.filter(([start, end]) => start === end).map(([port]) => port),
                ...exposures.map(({ publicPort }) => publicPort),
                ...listeningPorts,
            ]),
        ]
            .filter((port) => port > 0 && port < 65536)
            .sort((a, b) => a - b);
        return { ports, listeningPorts };
    }
}

/** Null while its Agent has a change still to try; after one that failed, a scan shows what the Server leaves open. */
async function settledFirewall(nodeId: string): Promise<{ revision: string; online: boolean } | null> {
    const [node, desired] = await Promise.all([
        dataAccess.client.computeNode.findUnique({
            where: { id: nodeId },
            select: {
                agentVersion: true,
                securityAppliedRevision: true,
                securityFailedRevision: true,
                lastSeenAt: true,
            },
        }),
        securityPolicyService.desiredStateFor(nodeId),
    ]);
    const online = !isAgentSilent(node?.lastSeenAt ?? null);
    if (!agentSupportsSecurity(node?.agentVersion ?? null)) return { revision: "", online };
    return desired && [node?.securityAppliedRevision, node?.securityFailedRevision].includes(desired.revision)
        ? { revision: desired.revision, online }
        : null;
}

function scanDue(node: { securityCheckRequestedAt: Date | null; exposureScan: { scannedAt: Date } | null }, now: Date) {
    const last = node.exposureScan?.scannedAt;
    if (!last) return true;
    if (node.securityCheckRequestedAt && last < node.securityCheckRequestedAt) return true;
    return now.getTime() - last.getTime() >= SCAN_INTERVAL_MS;
}

export async function probePorts(
    address: string,
    ports: number[],
    timeoutMs = CONNECT_TIMEOUT_MS,
): Promise<{ open: number[]; silent: number[] }> {
    const found = { open: [] as number[], closed: [] as number[], silent: [] as number[] };
    const queue = [...ports];
    const worker = async () => {
        for (let port = queue.shift(); port !== undefined; port = queue.shift()) {
            found[await probePort(address, port, timeoutMs)].push(port);
        }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, ports.length) }, worker));
    const sorted = (values: number[]) => values.sort((a, b) => a - b);
    return { open: sorted(found.open), silent: sorted(found.silent) };
}

/** closed: the Server, or a router on the way, answered; silent: something drops it. */
export function probePort(
    address: string,
    port: number,
    timeoutMs = CONNECT_TIMEOUT_MS,
): Promise<"open" | "closed" | "silent"> {
    return new Promise((resolve) => {
        const socket = new Socket();
        const done = (state: "open" | "closed" | "silent") => {
            socket.destroy();
            resolve(state);
        };
        socket.setTimeout(timeoutMs, () => done("silent"));
        socket.once("connect", () => done("open"));
        socket.once("error", () => done("closed"));
        socket.connect(port, address);
    });
}

const exposureScanService = new ExposureScanService();
export default exposureScanService;
