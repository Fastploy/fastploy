import * as z from "zod";
import { AGENT_CAPABILITIES, type AgentCapability } from "./capabilities";
import {
    byteCountZodModel,
    cidrZodModel,
    detailZodModel,
    identityKeyZodModel,
    idZodModel,
    portZodModel,
    revisionZodModel,
    sealingKeyZodModel,
    shortTextZodModel,
    versionZodModel,
    wireGuardKeyZodModel,
} from "./formats";

/** N and N−1 once there is a version 2. */
export const AGENT_PROTOCOL = { min: 1, max: 1 } as const;

export const agentFactsZodModel = z.strictObject({
    hostname: z.string().min(1).max(253),
    os: z.strictObject({
        id: shortTextZodModel,
        version: shortTextZodModel,
        kernel: shortTextZodModel,
        bootId: shortTextZodModel,
    }),
    arch: z.enum(["amd64", "arm64"]),
    cpus: z.number().int().min(1),
    memoryBytes: byteCountZodModel,
    addresses: z.strictObject({
        lan: z.array(cidrZodModel).max(64),
        publicIpv4: z.ipv4().nullable(),
    }),
    /** Null before install step 6; `error` when fastploy-volumes.service failed at boot. */
    volumeFs: z
        .strictObject({
            kind: z.enum(["loop", "device"]),
            sizeBytes: byteCountZodModel,
            freeBytes: byteCountZodModel,
            reflink: z.boolean(),
            error: detailZodModel.nullable(),
        })
        .nullable(),
    mesh: z
        .strictObject({
            publicKey: wireGuardKeyZodModel,
            listenPort: portZodModel,
            appliedRevision: revisionZodModel.nullable(),
        })
        .nullable(),
    /**
     * Fastploy's containerd: null before install step 8 made its socket. `healthy` is false while it does not answer,
     * with the version it last answered with, empty before the first answer.
     */
    runtime: z.strictObject({ containerdVersion: shortTextZodModel, healthy: z.boolean() }).nullable(),
    clock: z.strictObject({ synchronized: z.boolean() }),
});

/** The kinds whose document the Agent keeps on disk, to run from it with the control plane away. */
export const AGENT_KEPT_DOCUMENTS = [
    "security.desired",
    "mesh.config",
    "workloads.desired",
    "net.config",
    "proxy.config",
    "storage.credentials",
] as const;

const isCapability = (name: string): name is AgentCapability =>
    (AGENT_CAPABILITIES as readonly string[]).includes(name);

/** Sent base64url-encoded in `X-Fastploy-Hello`, at most 16 KiB. */
export const agentHelloZodModel = z.strictObject({
    protocol: z.number().int().min(1),
    minProtocol: z.number().int().min(1),
    agent: z.strictObject({
        version: versionZodModel,
        commit: z.string().regex(/^[a-f0-9]{7,40}$/),
        bundle: versionZodModel.nullable(),
    }),
    server: z.strictObject({ id: idZodModel, identityKey: identityKeyZodModel, sealingKey: sealingKeyZodModel }),
    /** One this control plane does not know is left out: Agents update after it, so one may still name one it lost. */
    capabilities: z
        .array(z.string().max(64))
        .max(64)
        .transform((named) => named.filter(isCapability)),
    facts: agentFactsZodModel,
    /**
     * The documents the Server applied and can no longer read, such as after a disk error. An Agent that waits for its
     * update leaves it out.
     */
    lostDocuments: z.array(z.enum(AGENT_KEPT_DOCUMENTS)).max(AGENT_KEPT_DOCUMENTS.length).default([]),
});

/** The gateway's stateless challenge: base64url(expiry[8] ‖ random[16] ‖ HMAC-SHA256[32]), valid 60 seconds. */
export const agentChallengeZodModel = z.strictObject({ challenge: z.string().regex(/^[A-Za-z0-9_-]{75}$/) });

export const agentWelcomeZodModel = z.strictObject({
    protocol: z.number().int().min(1),
    sessionId: idZodModel,
    desired: z.strictObject({
        securityRevision: revisionZodModel.nullable(),
        meshRevision: revisionZodModel.nullable(),
        bundleVersion: versionZodModel.nullable(),
    }),
});

/** Carries the protocol range the control plane serves. */
export const agentRefusalZodModel = z.strictObject({
    refused: z.enum(["revoked", "fenced", "protocol"]),
    protocol: z.strictObject({ min: z.number().int().min(1), max: z.number().int().min(1) }),
});

export type AgentHello = z.infer<typeof agentHelloZodModel>;
