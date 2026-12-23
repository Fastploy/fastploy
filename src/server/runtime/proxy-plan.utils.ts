import { createHash } from "node:crypto";
import type { ProxyConfig } from "@/shared/agent-protocol/v1/proxy";
import { type TrafficSettings, visitorLimit } from "@/shared/model/traffic-protection.model";
import { covers } from "../domains/certificate-name.utils";

/** How long a removed target, or a proxy being replaced, keeps its requests and WebSockets. */
const DRAIN_SECONDS = 30;
/** A target takes requests once it answers its check, every second, within 5 seconds. */
const HEALTH_INTERVAL_SECONDS = 1;
const HEALTH_TIMEOUT_SECONDS = 5;

export type PlanProtection = NonNullable<ProxyConfig["routes"][number]["protection"]>;

export type PlanRoute = {
    id: string;
    appId: string;
    hostname: string;
    pathPrefix: string;
    port: number;
    cloudflareProxied: boolean;
    /** Its App was stopped by its owner, so no Replica will come. */
    stopped: boolean;
    traffic: TrafficSettings;
    protection: PlanProtection | null;
    /** Null for a connection check. */
    healthPath: string | null;
    replicas: { address: string; server: string }[];
};

/** `tls` routes a shared port by hostname; `mysql` is the TLS gate on a port of its own. */
export type PlanTcpRoute = {
    appId: string;
    kind: "direct" | "pooled";
    protocol: "tls" | "mysql";
    port: number;
    hostname: string;
    targetPort: number;
    /** Empty for anyone. */
    allowedAddresses: string[];
    replicas: { address: string; server: string }[];
};

export type PlanCertificate = { id: string; names: string[]; chain: string; fingerprint: string };

export type ProxyPlanInput = {
    cloudflareRanges: string[];
    blocking: { countries: string[]; addresses: string[] };
    routes: PlanRoute[];
    tcpRoutes: PlanTcpRoute[];
    certificates: PlanCertificate[];
    defaultCertificateId: string | null;
    /** The Server's Agent names `proxy.stopped`: an older one refuses a document with a key it does not know. */
    tellsStopped: boolean;
    seal(certificate: PlanCertificate): string;
};

export type ProxyPlan = {
    revision: string;
    /** Seals each certificate's key, so only a document that is sent is built. */
    payload(): ProxyConfig;
    fingerprints: string[];
};

const target = (address: string, port: number) =>
    address.includes(":") ? `[${address}]:${port}` : `${address}:${port}`;
const sortedUnique = (values: string[]) => [...new Set(values)].sort();
const targetsOf = (replicas: PlanRoute["replicas"], port: number) =>
    replicas
        .map(({ address, server }) => ({ address: target(address, port), server }))
        .sort((a, b) => a.address.localeCompare(b.address));

/** So a route keeps its ID, and its open connections, across documents. */
function stableUuid(text: string): string {
    const hex = createHash("sha256").update(text).digest("hex");
    const variant = ((Number.parseInt(hex[16] ?? "0", 16) & 0x3) | 0x8).toString(16);
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function tcpRoute(entry: PlanTcpRoute): ProxyConfig["tcpRoutes"][number] {
    return {
        id: stableUuid(`${entry.appId}/${entry.kind}`),
        app: entry.appId,
        protocol: entry.protocol,
        port: entry.port,
        host: entry.hostname,
        targets: targetsOf(entry.replicas, entry.targetPort),
        allowedAddresses: sortedUnique(entry.allowedAddresses),
    };
}

/**
 * `stopped` only when true, and only to an Agent that knows it: a running App's route, and every route for an older
 * Agent, stays the document it decodes, with the same revision.
 */
function route(entry: PlanRoute, tellsStopped: boolean): ProxyConfig["routes"][number] {
    const limit = visitorLimit(entry.traffic);
    return {
        id: entry.id,
        app: entry.appId,
        host: entry.hostname,
        pathPrefix: entry.pathPrefix,
        throughCloudflare: entry.cloudflareProxied,
        ...(entry.stopped && tellsStopped ? { stopped: true as const } : {}),
        targets: targetsOf(entry.replicas, entry.port),
        healthCheck: {
            path: entry.healthPath,
            port: null,
            intervalSeconds: HEALTH_INTERVAL_SECONDS,
            timeoutSeconds: HEALTH_TIMEOUT_SECONDS,
        },
        traffic: {
            allowedAddresses: sortedUnique(entry.traffic.allowedAddresses),
            limit: limit
                ? {
                      average: limit.average,
                      periodSeconds: limit.period === "MINUTE" ? 60 : 1,
                      burst: limit.burst,
                      concurrent: limit.concurrent,
                  }
                : null,
            securityHeaders: entry.traffic.securityHeaders,
        },
        protection: entry.protection,
    };
}

/**
 * A Route whose hostname no issued certificate covers is left out, so Cloudflare never meets a wrong one; a MySQL gate
 * needs none, its server does TLS. The revision names each certificate by its chain rather than its sealed key, which
 * differs each time it is sealed.
 */
export function proxyPlan(input: ProxyPlanInput): ProxyPlan {
    const certificates = [...input.certificates].sort((a, b) => a.id.localeCompare(b.id));
    const covered = (hostname: string) => certificates.some(({ names }) => covers(names, hostname));
    const servable = input.routes
        .filter((entry) => covered(entry.hostname))
        .sort((a, b) => a.hostname.localeCompare(b.hostname) || a.pathPrefix.localeCompare(b.pathPrefix));
    const tcpServable = input.tcpRoutes
        .filter((entry) => entry.protocol === "mysql" || covered(entry.hostname))
        .sort((a, b) => a.port - b.port || a.hostname.localeCompare(b.hostname));
    const hostnames = [
        ...servable.map(({ hostname }) => hostname),
        ...tcpServable.filter(({ protocol }) => protocol === "tls").map(({ hostname }) => hostname),
    ];
    const used = certificates.filter(
        ({ id, names }) => id === input.defaultCertificateId || hostnames.some((hostname) => covers(names, hostname)),
    );
    const defaultCertificate = used.some(({ id }) => id === input.defaultCertificateId)
        ? input.defaultCertificateId
        : null;
    const document = (sealedKey: (certificate: PlanCertificate) => string): ProxyConfig => ({
        cloudflareRanges: sortedUnique(input.cloudflareRanges),
        defaultCertificate,
        certificates: used.map((certificate) => ({
            id: certificate.id,
            chain: certificate.chain,
            sealedKey: sealedKey(certificate),
        })),
        blocking: {
            countries: sortedUnique(input.blocking.countries),
            addresses: sortedUnique(input.blocking.addresses),
        },
        drainSeconds: DRAIN_SECONDS,
        routes: servable.map((entry) => route(entry, input.tellsStopped)),
        tcpRoutes: tcpServable.map(tcpRoute),
    });
    const hash = createHash("sha256")
        .update(JSON.stringify(document(({ fingerprint }) => fingerprint)))
        .digest("hex");
    return {
        revision: `sha256:${hash}`,
        payload: () => document(input.seal),
        fingerprints: used.map(({ fingerprint }) => fingerprint),
    };
}
