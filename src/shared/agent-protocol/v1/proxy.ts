import * as z from "zod";
import {
    addressOrCidrZodModel,
    cidrZodModel,
    idZodModel,
    portZodModel,
    recordIdZodModel,
    sealedZodModel,
    serverNameZodModel,
    timestampZodModel,
} from "./formats";

const hostZodModel = z
    .string()
    .max(253)
    .regex(/^(\*\.)?([a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?\.)*[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?$/);
/** A target's address, `host:port`: an IPv4 address, or a bracketed IPv6 one. */
const targetAddressZodModel = z.string().regex(/^(\d{1,3}(\.\d{1,3}){3}|\[[0-9a-fA-F:.]+\]):\d{1,5}$/);
const secondsZodModel = z.number().int().min(1).max(3600);

const proxyTargetZodModel = z.strictObject({ address: targetAddressZodModel, server: serverNameZodModel });

/**
 * Each password only as a bcrypt hash; none lets nobody in. Team login sends the one cookie to its verify address on
 * the control plane.
 */
const proxyProtectionZodModel = z.discriminatedUnion("kind", [
    z.strictObject({
        kind: z.literal("password"),
        logins: z
            .array(
                z.strictObject({
                    username: z
                        .string()
                        .min(1)
                        .max(255)
                        .regex(/^[^:]+$/),
                    passwordHash: z.string().regex(/^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/),
                }),
            )
            .max(100),
        verifyUrl: z.null(),
        cookie: z.null(),
    }),
    z.strictObject({
        kind: z.literal("team"),
        logins: z.array(z.never()).max(0),
        verifyUrl: z.url({ protocol: /^https?$/ }).max(2048),
        cookie: z
            .string()
            .min(1)
            .max(128)
            .regex(/^[A-Za-z0-9_-]+$/),
    }),
]);

/** Certificate keys are sealed to the Server. agent/internal/proto/v1/proxy.go holds the same shape. */
export const proxyConfigZodModel = z.strictObject({
    cloudflareRanges: z.array(cidrZodModel).max(256),
    defaultCertificate: z.string().min(1).max(128).nullable(),
    certificates: z
        .array(
            z.strictObject({
                id: z.string().min(1).max(128),
                chain: z
                    .string()
                    .startsWith("-----BEGIN CERTIFICATE-----")
                    .max(64 * 1024),
                sealedKey: sealedZodModel,
            }),
        )
        .max(10_000),
    blocking: z.strictObject({
        countries: z.array(z.string().regex(/^[A-Z]{2}$/)).max(300),
        addresses: z.array(addressOrCidrZodModel).max(10_000),
    }),
    drainSeconds: secondsZodModel,
    routes: z
        .array(
            z.strictObject({
                id: idZodModel,
                app: recordIdZodModel,
                host: hostZodModel,
                pathPrefix: z.string().startsWith("/").max(2048),
                throughCloudflare: z.boolean(),
                /**
                 * Its App was stopped by its owner: the proxy says so rather than asking visitors to try again. Sent
                 * only as true, and only to an Agent that names `proxy.stopped`, whose decoder knows it.
                 */
                stopped: z.literal(true).optional(),
                targets: z.array(proxyTargetZodModel).max(1000),
                healthCheck: z.strictObject({
                    path: z.string().startsWith("/").max(2048).nullable(),
                    port: portZodModel.nullable(),
                    intervalSeconds: secondsZodModel,
                    timeoutSeconds: secondsZodModel,
                }),
                traffic: z.strictObject({
                    allowedAddresses: z.array(addressOrCidrZodModel).max(1024),
                    limit: z
                        .strictObject({
                            average: z.number().int().min(1).max(100_000),
                            periodSeconds: secondsZodModel,
                            burst: z.number().int().min(1).max(100_000),
                            concurrent: z.number().int().min(1).max(10_000).nullable(),
                        })
                        .nullable(),
                    securityHeaders: z.boolean(),
                }),
                protection: proxyProtectionZodModel.nullable(),
            }),
        )
        .max(10_000),
    /**
     * Public databases: `tls` terminates TLS for the hostname on a shared port (PostgreSQL, its pooler, Redis,
     * MongoDB); `mysql` is MySQL's and MariaDB's TLS gate on a port of the database's own, which lets through only
     * clients that ask for TLS and leaves TLS to the server.
     */
    tcpRoutes: z
        .array(
            z.strictObject({
                id: idZodModel,
                app: recordIdZodModel,
                protocol: z.enum(["tls", "mysql"]),
                port: portZodModel,
                host: hostZodModel,
                targets: z.array(proxyTargetZodModel).max(1000),
                allowedAddresses: z.array(addressOrCidrZodModel).max(1024),
            }),
        )
        .max(1000),
});

export type ProxyConfig = z.infer<typeof proxyConfigZodModel>;

const countZodModel = z.number().int().min(0);
/** Bounded, so no sum over time or over Apps overflows. */
const measuredSecondsZodModel = z.number().min(0).max(Number.MAX_SAFE_INTEGER);

/**
 * Per App: its last minute (for autoscaling) and totals since start. Each latency bucket has its own count, the
 * requests past the last bound last; refused requests are left out of the others.
 */
export const agentProxyStatsZodModel = z.strictObject({
    startedAt: timestampZodModel,
    latencyBuckets: z.array(measuredSecondsZodModel.positive()).max(64),
    apps: z.record(
        z.string().max(64),
        z.strictObject({
            requests: countZodModel,
            ratePerSecond: z.number().min(0),
            p50: z.number().min(0),
            p95: z.number().min(0),
            inFlight: z.number().int(),
            rateLimited: countZodModel,
            blocked: countZodModel,
            totals: z.strictObject({
                requests: countZodModel,
                responses: z.strictObject({
                    "2xx": countZodModel,
                    "3xx": countZodModel,
                    "4xx": countZodModel,
                    "5xx": countZodModel,
                }),
                durationSeconds: measuredSecondsZodModel,
                buckets: z.array(countZodModel).max(65),
                rateLimited: countZodModel,
                blocked: countZodModel,
            }),
        }),
    ),
});
export type AgentProxyStats = z.infer<typeof agentProxyStatsZodModel>;
