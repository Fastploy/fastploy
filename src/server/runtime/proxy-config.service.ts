import type { Prisma } from "@prisma/client";
import { PUBLIC_DATABASE_TYPES } from "@/shared/model/public-database.model";
import { CatchUtils } from "@/shared/utils/catch.utils";
import dataAccess from "../adapters/db.client";
import { publicDatabaseRoutes } from "../apps/public-database.utils";
import { AgeSealUtils } from "../compute/age-seal.utils";
import entranceService from "../compute/entrance.service";
import { type DnsListing, servesWebTraffic } from "../compute/entrance.utils";
import { ownAddresses, withOwnAddresses } from "../compute/own-addresses.utils";
import trafficBlockingService from "../compute/traffic-blocking.service";
import certificateService from "../domains/certificate.service";
import { currentCloudflareRanges } from "../utils/cloudflare-ips.utils";
import { databaseInRotation } from "./network-plan.utils";
import {
    type PlanCertificate,
    type PlanProtection,
    type PlanRoute,
    type ProxyPlan,
    proxyPlan,
} from "./proxy-plan.utils";
import { proxyProtection } from "./proxy-protection.utils";

type ProxyServer = DnsListing & {
    id: string;
    computeId: string;
    sealingPublicKey: string;
    roles: readonly string[];
    /** Its Agent's, from its last hello. */
    capabilities: readonly string[];
};

const reachable = {
    desiredState: "RUN",
    address: { not: null },
    // A Server about to restart or declared lost has its Replicas out of every endpoint.
    server: { endpointsWithdrawnAt: null, lostAt: null },
} satisfies Prisma.ReplicaWhereInput;
const inRotation = { ...reachable, ready: true } satisfies Prisma.ReplicaWhereInput;

const publicDatabaseSelect = {
    id: true,
    appType: true,
    publicDomain: true,
    connectionPooling: true,
    allowedAddresses: true,
    appPorts: { select: { port: true } },
    publicPorts: { select: { port: true, publicPort: true } },
    replicaRows: {
        where: { role: { in: ["APP", "POOLER"] }, ...reachable },
        select: { role: true, address: true, ready: true, servedSince: true, server: { select: { name: true } } },
    },
} satisfies Prisma.AppSelect;

const appDomainSelect = {
    id: true,
    hostname: true,
    pathPrefix: true,
    port: true,
    cloudflareProxied: true,
    unverifiedIn: true,
    domain: { select: { status: true } },
    app: {
        select: {
            id: true,
            desiredState: true,
            rateLimit: true,
            rateLimitAverage: true,
            rateLimitPeriod: true,
            rateLimitBurst: true,
            rateLimitConcurrent: true,
            allowedAddresses: true,
            securityHeaders: true,
            protection: true,
            appBasicAuths: { select: { id: true, username: true, password: true }, orderBy: { username: "asc" } },
            healthChechHttpGetPath: true,
            replicaRows: {
                where: { role: "APP", ...inRotation },
                select: { address: true, server: { select: { name: true } } },
            },
        },
    },
} satisfies Prisma.AppDomainSelect;

/**
 * A change to traffic protection, protection or blocking reaches the proxy without a deploy, once its service wakes the
 * Servers.
 */
class ProxyConfigService {
    async desiredFor(server: ProxyServer, now = new Date()): Promise<ProxyPlan> {
        // A Server without the Web traffic role serves no App domain once resolvers forgot it: its proxy drains.
        const serves = servesWebTraffic(server, now);
        const [domains, databases, issued, blocking, own] = await Promise.all([
            // An App being deleted is gone from the internet at once, even while its deletion retries.
            serves
                ? dataAccess.client.appDomain.findMany({
                      where: { app: { environment: { computeId: server.computeId }, deletionStatus: null } },
                      select: appDomainSelect,
                  })
                : [],
            serves
                ? dataAccess.client.app.findMany({
                      where: {
                          environment: { computeId: server.computeId },
                          publicDomain: { not: null },
                          appType: { in: [...PUBLIC_DATABASE_TYPES] },
                      },
                      select: publicDatabaseSelect,
                  })
                : [],
            certificateService.issuedFor(server.computeId),
            trafficBlockingService.desiredFor(server.computeId, now),
            ownAddresses(server.computeId),
        ]);
        const certificates: PlanCertificate[] = issued.flatMap(({ id, names, chain, fingerprint }) =>
            chain && fingerprint ? [{ id, names, chain, fingerprint }] : [],
        );
        const encryptedKeys = new Map(issued.map(({ id, encryptedKey }) => [id, encryptedKey]));
        const cloudflare = currentCloudflareRanges();
        const apps = new Map(domains.map(({ app }) => [app.id, app]));
        const protections = new Map(
            await Promise.all([...apps.values()].map(async (app) => [app.id, await proxyProtection(app)] as const)),
        );
        return proxyPlan({
            cloudflareRanges: [...cloudflare.ipv4, ...cloudflare.ipv6],
            blocking: { countries: blocking.blocking.countries, addresses: blocking.blocking.addresses },
            routes: domains
                .filter(({ domain, unverifiedIn }) => !unverifiedIn && (!domain || domain.status === "VERIFIED"))
                .map((appDomain) => planRoute(appDomain, own, protections.get(appDomain.app.id) ?? null)),
            tcpRoutes: databases.flatMap((database) => planTcpRoutes(database, own)),
            certificates,
            defaultCertificateId: issued.find(({ computeWide }) => computeWide)?.id ?? null,
            tellsStopped: server.capabilities.includes("proxy.stopped"),
            seal: (certificate) =>
                AgeSealUtils.seal(
                    server.sealingPublicKey,
                    Buffer.from(certificateService.keyOf({ encryptedKey: encryptedKeys.get(certificate.id) ?? null })),
                ).toString("base64"),
        });
    }

    /**
     * A Server's first document makes its proxy one an entrance may count on, so the Compute's entrances are published
     * again.
     */
    async recordApplied(serverId: string, revision: string, fingerprints: string[]): Promise<void> {
        const before = await dataAccess.client.computeNode.findUniqueOrThrow({
            where: { id: serverId },
            select: { computeId: true, proxyAppliedRevision: true },
        });
        await dataAccess.client.computeNode.update({
            where: { id: serverId },
            data: { proxyAppliedRevision: revision, proxyCertificates: fingerprints },
        });
        if (before.proxyAppliedRevision === null)
            CatchUtils.detach(entranceService.publish(before.computeId), "[Entrances] Not published");
    }
}

type AppDomainRow = Prisma.AppDomainGetPayload<{ select: typeof appDomainSelect }>;

function planRoute(appDomain: AppDomainRow, own: string[], protection: PlanProtection | null): PlanRoute {
    const { app } = appDomain;
    return {
        id: appDomain.id,
        appId: app.id,
        hostname: appDomain.hostname,
        pathPrefix: appDomain.pathPrefix,
        port: appDomain.port,
        cloudflareProxied: appDomain.cloudflareProxied,
        stopped: app.desiredState === "STOPPED",
        traffic: { ...app, allowedAddresses: withOwnAddresses(app.allowedAddresses, own) },
        protection,
        healthPath: app.healthChechHttpGetPath?.startsWith("/") ? app.healthChechHttpGetPath : null,
        replicas: app.replicaRows.flatMap(({ address, server }) => (address ? [{ address, server: server.name }] : [])),
    };
}

function planTcpRoutes(database: Prisma.AppGetPayload<{ select: typeof publicDatabaseSelect }>, own: string[]) {
    return publicDatabaseRoutes({
        ...database,
        allowedAddresses: withOwnAddresses(database.allowedAddresses, own),
        replicas: ["APP", "POOLER"]
            .flatMap((role) => databaseInRotation(database.replicaRows.filter((replica) => replica.role === role)))
            .flatMap(({ role, address, server }) => (address ? [{ role, address, server: server.name }] : [])),
    });
}

const proxyConfigService = new ProxyConfigService();
export default proxyConfigService;
