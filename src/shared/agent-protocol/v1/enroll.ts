import * as z from "zod";
import {
    detailZodModel,
    identityKeyZodModel,
    idZodModel,
    sealingKeyZodModel,
    serverNameZodModel,
    signatureZodModel,
    versionZodModel,
} from "./formats";
import { agentFactsZodModel } from "./hello";

/**
 * `proof` and `sealingKeySignature` are the identity key's signatures, so the keys registered are the keys the
 * installer holds.
 */
export const agentEnrollRequestZodModel = z.strictObject({
    setupCode: z.string().min(16).max(64),
    identityKey: identityKeyZodModel,
    sealingKey: sealingKeyZodModel,
    sealingKeySignature: signatureZodModel,
    facts: agentFactsZodModel,
    proof: signatureZodModel,
});

export const agentEnrollAnswerZodModel = z.strictObject({
    serverId: idZodModel,
    computeId: idZodModel,
    name: serverNameZodModel,
    /** Null until the Compute's mesh is planned. */
    meshAddress: z.cidrv4().nullable(),
    /** Null until a Server bundle is published. */
    bundleVersion: versionZodModel.nullable(),
});

/** Every protocol 1 refusal over HTTPS, with a reason a person can read. */
export const agentErrorZodModel = z.strictObject({ error: z.string().min(1).max(1000) });

/** In the order `fastploy-agent install` runs them. */
export const AGENT_INSTALL_STEPS = [
    "preflight",
    "enroll",
    "packages",
    "session",
    "firewall",
    "volumes",
    "mesh",
    "runtime",
    "network",
    "proxy",
    "checks",
    "installed",
] as const;

export const agentProgressZodModel = z.strictObject({
    step: z.enum(AGENT_INSTALL_STEPS),
    state: z.enum(["RUNNING", "SUCCEEDED", "FAILED", "SKIPPED"]),
    detail: detailZodModel.nullable(),
});

/** Where the install of a Server stands while the Server has not joined its Compute: its latest step. */
export const serverInstallStateZodModel = agentProgressZodModel.pick({ step: true, detail: true }).extend({
    /** SILENT once nothing was reported for so long that the command on the Server most likely stopped. */
    state: z.enum(["INSTALLING", "SILENT", "FAILED"]),
    reportedAt: z.string().nullable(),
});

export type ServerInstallState = z.infer<typeof serverInstallStateZodModel>;
export type AgentEnrollRequest = z.infer<typeof agentEnrollRequestZodModel>;
export type AgentEnrollAnswer = z.infer<typeof agentEnrollAnswerZodModel>;
export type AgentProgress = z.infer<typeof agentProgressZodModel>;
