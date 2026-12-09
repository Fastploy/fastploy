import * as z from "zod";
import { recordIdZodModel } from "./formats";
import { leaseWorkloadZodModel } from "./runtime";

/** It names the Agent's nftables sets and chains, so letters, digits, `_` and `-` only. */
const isolationIdZodModel = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/);
const portZodModel = z.int().min(1).max(65_535);
/** Nothing crosses Environments whatever it says. */
const trafficRuleZodModel = z.enum(["ALLOW_ALL", "INTERNET_ONLY", "ENVIRONMENT_ONLY", "DENY_ALL"]);
const privateNameZodModel = z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/);

/**
 * Connections to a private address are spread over its App's ready Replicas. A public port goes only to the App's own
 * Replicas when it keeps the client's address, else to any, masqueraded over `wg0`. `servers` are the Compute's App
 * Servers with their wg0 addresses, every one but this Server its takeover set; `moved` lists fenceable workloads moved
 * away from a Server that has not acknowledged the move, which members answer its probes with.
 */
export const netConfigZodModel = z.strictObject({
    addresses: z
        .array(
            z.strictObject({
                address: z.ipv4(),
                app: recordIdZodModel,
                environment: recordIdZodModel,
                names: z.array(privateNameZodModel).max(64),
                endpoints: z.array(z.ipv4()).max(1024),
            }),
        )
        .max(16_384),
    isolation: z.strictObject({
        apps: z
            .array(
                z.strictObject({
                    app: isolationIdZodModel,
                    environment: isolationIdZodModel,
                    inbound: trafficRuleZodModel,
                    outbound: trafficRuleZodModel,
                    peers: z.array(isolationIdZodModel).max(1024).nullable(),
                    ports: z.array(z.strictObject({ port: portZodModel, protocol: z.enum(["TCP", "UDP"]) })).max(256),
                    proxyPorts: z.array(portZodModel).max(16),
                    pooler: z
                        .strictObject({
                            ports: z.array(portZodModel).min(1).max(16),
                            database: portZodModel,
                            public: portZodModel.nullable(),
                        })
                        .nullable(),
                }),
            )
            .max(16_384),
        members: z
            .array(
                z.strictObject({
                    address: z.ipv4(),
                    app: isolationIdZodModel,
                    environment: isolationIdZodModel,
                    role: z.enum(["APP", "TASK", "POOLER", "BACKUP", "BUILD"]),
                }),
            )
            .max(65_536),
        hosts: z.array(z.ipv4()).max(1024),
        registry: z.array(z.string().regex(/^\d{1,3}(?:\.\d{1,3}){3}:\d{1,5}$/)).max(16),
    }),
    ports: z
        .array(
            z.strictObject({
                port: z.int().min(1024).max(65_535),
                protocol: z.enum(["TCP", "UDP"]),
                address: z.ipv4(),
                target: portZodModel,
                keepClientAddress: z.boolean(),
            }),
        )
        .max(65_536),
    servers: z.array(z.strictObject({ server: recordIdZodModel, address: z.ipv4() })).max(1024),
    moved: z
        .array(
            z.strictObject({
                workload: leaseWorkloadZodModel,
                from: recordIdZodModel,
                epoch: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
            }),
        )
        .max(4096),
});

export type AgentNetConfig = z.infer<typeof netConfigZodModel>;
