import * as z from "zod";
import {
    byteCountZodModel,
    detailZodModel,
    ipv4EndpointZodModel,
    revisionZodModel,
    serverNameZodModel,
    timestampZodModel,
    versionZodModel,
    volumeNameZodModel,
    wireGuardKeyZodModel,
} from "./formats";
import { agentFactsZodModel } from "./hello";

export const agentRecordedZodModel = z.strictObject({ status: z.literal("recorded") });

/** An updated Agent confirms the version it runs when its session cannot open. */
export const agentInstalledZodModel = z.strictObject({ version: versionZodModel });

/** Sent when a fact of the hello changes. */
export const agentFactsReportZodModel = agentFactsZodModel;

export const agentStorageReportZodModel = z.strictObject({
    collectedAt: timestampZodModel,
    filesystem: z
        .strictObject({
            kind: z.enum(["loop", "device"]),
            device: z.string().regex(/^\/dev\/[A-Za-z0-9/_.:-]{1,240}$/),
            sizeBytes: byteCountZodModel,
            usedBytes: byteCountZodModel,
            freeBytes: byteCountZodModel,
            reflink: z.boolean(),
            /** Null for a named device. */
            directIo: z.boolean().nullable(),
        })
        .nullable(),
    error: detailZodModel.nullable(),
    volumes: z
        .array(
            z.strictObject({
                id: volumeNameZodModel,
                sizeBytes: byteCountZodModel,
                /** The bytes the image takes on the volume filesystem. */
                allocatedBytes: byteCountZodModel,
                snapshots: z.number().int().min(0),
                mounted: z.boolean(),
                /** Of an image a move made: the `AppVolume` it is, and when its copy was complete. */
                moved: z.strictObject({ appVolume: volumeNameZodModel, at: timestampZodModel }).optional(),
            }),
        )
        .max(10_000),
    /** Kept in orphan/, never deleted. */
    orphans: z
        .array(
            z.strictObject({
                id: volumeNameZodModel,
                sizeBytes: byteCountZodModel,
                allocatedBytes: byteCountZodModel,
                quarantinedAt: timestampZodModel,
            }),
        )
        .max(10_000),
    /** Copies restored on another Server while this one was away, kept in returned/. */
    returned: z
        .array(
            z.strictObject({
                id: volumeNameZodModel,
                sizeBytes: byteCountZodModel,
                allocatedBytes: byteCountZodModel,
                returnedAt: timestampZodModel,
                sha256: z.string().regex(/^[0-9a-f]{64}$/),
            }),
        )
        .max(10_000),
    /** Unfinished images the Agent cannot remove yet. An Agent that waits for its update leaves it out. */
    leftoverBytes: byteCountZodModel.default(0),
});

export const agentMeshReportZodModel = z.strictObject({
    collectedAt: timestampZodModel,
    appliedRevision: revisionZodModel.nullable(),
    peers: z
        .array(
            z.strictObject({
                server: serverNameZodModel,
                publicKey: wireGuardKeyZodModel,
                endpoint: ipv4EndpointZodModel.nullable(),
                lastHandshakeAt: timestampZodModel.nullable(),
                rxBytes: byteCountZodModel,
                txBytes: byteCountZodModel,
                rttMicros: z.number().int().min(0).nullable(),
            }),
        )
        .max(256),
    /** The outside probe's nonces the firewall captured. */
    probes: z
        .array(z.strictObject({ nonce: z.string().regex(/^[A-Za-z0-9_-]{22}$/), receivedAt: timestampZodModel }))
        .max(64),
});
