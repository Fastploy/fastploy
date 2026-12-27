import * as z from "zod";
import { buildRunResultZodModel } from "./builds";
import {
    addressOrCidrZodModel,
    byteCountZodModel,
    cidrZodModel,
    detailZodModel,
    idZodModel,
    ipv4EndpointZodModel,
    portZodModel,
    sealedZodModel,
    serverNameZodModel,
    sha256HexZodModel,
    versionZodModel,
    volumeNameZodModel,
    wireGuardKeyZodModel,
} from "./formats";
import { taskRunResultZodModel } from "./runtime";

/** agent/internal/proto/v1/work.go has the same structs. */

const base64ZodModel = z.base64().max(1_048_576);
const kernelZodModel = z.string().regex(/^[A-Za-z0-9._+-]{1,128}$/);

export const bundleApplyZodModel = z.strictObject({
    version: versionZodModel,
    release: base64ZodModel,
    releaseSignature: z.base64().max(128),
});

export const cleanupZodModel = z.strictObject({ mode: z.enum(["UNINSTALL", "FINALIZE"]), eraseData: z.boolean() });
const meshPeerZodModel = z.strictObject({
    server: serverNameZodModel,
    publicKey: wireGuardKeyZodModel,
    path: z.enum(["LAN", "DIRECT", "HUB", "RELAY"]),
    endpoint: ipv4EndpointZodModel.nullable(),
    previousEndpoint: ipv4EndpointZodModel.nullable(),
    /**
     * Makes the change a trial, checked by a ping over wg0 for this many seconds and reverted without an answer: with
     * previousEndpoint an endpoint swap, with via on a LAN or DIRECT peer a move off the hub.
     */
    revertAfter: z.number().int().min(1).max(600).nullable(),
    via: serverNameZodModel.nullable(),
    /** A move off the hub being probed: a WireGuard peer with no addresses, with or without an endpoint. */
    probe: z.boolean(),
    allowedIps: z.array(cidrZodModel).max(1024),
    keepalive: z.number().int().min(1).max(600).nullable(),
});

/**
 * Its revision is the work item's. `containerSubnet` is null until the Server has one. `forward` is empty except on a
 * hub: each entry forwards one direction of one pair of Servers' networks over wg0.
 */
export const meshConfigZodModel = z.strictObject({
    self: z.strictObject({
        address: z.cidrv4(),
        listenPort: portZodModel,
        containerSubnet: z.cidrv4().nullable(),
        forward: z.array(z.strictObject({ from: z.cidrv4(), to: z.cidrv4() })).max(4096),
    }),
    peers: z.array(meshPeerZodModel).max(256),
});

/** Announced before they are sent (unpadded base64url of 16 bytes). */
export const meshProbeZodModel = z.strictObject({
    nonces: z
        .array(z.string().regex(/^[A-Za-z0-9_-]{22}$/))
        .min(1)
        .max(8),
});

/** The trials the Agent reverted. */
export const meshConfigResultZodModel = z.strictObject({
    reverted: z
        .array(
            z.strictObject({
                server: serverNameZodModel,
                path: z.enum(["LAN", "DIRECT"]),
                endpoint: ipv4EndpointZodModel.nullable(),
            }),
        )
        .max(256),
});

/** The Agent puts the previous binary back when the new one does not take over. */
export const proxyUpgradeZodModel = z.strictObject({ version: versionZodModel });

export const rebootZodModel = z.strictObject({
    kernel: kernelZodModel.nullable(),
    fallbackKernel: kernelZodModel.nullable(),
});

/** The kernel the Server booted, which the Agent after the boot reports; another than the one named did not boot. */
export const rebootResultZodModel = z.strictObject({ kernel: kernelZodModel });

/** Killed after `timeoutSeconds`. Sent only while no build runs; no build starts until its result. */
export const registryGcZodModel = z.strictObject({
    timeoutSeconds: z.number().int().min(1).max(3600),
});

export const securityDesiredZodModel = z.strictObject({
    lockdown: z.enum(["OFF", "STANDARD", "STRICT"]),
    trustedInterfaces: z.array(z.string().regex(/^[A-Za-z0-9_.:-]{1,15}$/)).max(32),
    rules: z
        .array(
            z.strictObject({
                protocol: z.enum(["tcp", "udp"]),
                portStart: portZodModel,
                portEnd: portZodModel,
                source: z.union([z.literal(""), addressOrCidrZodModel]),
            }),
        )
        .max(4096),
    automaticUpdates: z.boolean().nullable(),
    blocking: z
        .strictObject({
            addresses: z.array(addressOrCidrZodModel).max(10_000),
            countries: z.array(z.string().regex(/^[A-Z]{2}$/)).max(250),
            countryRangesHash: z.union([z.literal(""), sha256HexZodModel]),
            exempt: z.array(addressOrCidrZodModel).max(10_000),
        })
        .nullable(),
});

export const securityKeyRemovalZodModel = z.strictObject({
    account: z.string().regex(/^[a-z_][a-z0-9_-]{0,31}$/),
    fingerprint: z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/),
});

export const securityOperationZodModel = z.strictObject({
    action: z.enum(["UPDATE_SECURITY", "UPDATE_ALL", "SET_BOOT_KERNEL"]),
    kernel: kernelZodModel.nullable(),
});

export const securityReportRequestZodModel = z.strictObject({});

/** Containerd answers, and a container drops from root to an unprivileged user within a minute. */
export const runtimeCheckZodModel = z.strictObject({});

export const updateZodModel = z.strictObject({
    release: base64ZodModel,
    releaseSignature: z.base64().max(128),
    version: versionZodModel,
    sha256: sha256HexZodModel,
    size: byteCountZodModel,
});

const ownerIdZodModel = z.number().int().min(0).max(4_294_967_294);

export const volumeCreateZodModel = z.strictObject({
    volume: volumeNameZodModel,
    sizeBytes: byteCountZodModel,
    /** Root's when null. */
    owner: z.strictObject({ uid: ownerIdZodModel, gid: ownerIdZodModel }).nullable(),
    /** The Agent's default when null. */
    extentSizeHintBytes: byteCountZodModel.nullable(),
});
/** Online when mounted; a volume never shrinks. */
export const volumeResizeZodModel = z.strictObject({ volume: volumeNameZodModel, sizeBytes: byteCountZodModel });
export const volumeDeleteZodModel = z.strictObject({ volume: volumeNameZodModel });
/** Kept and reported, never deleted. */
export const volumeQuarantineZodModel = z.strictObject({ volume: volumeNameZodModel });
/**
 * Kept for download and never mounted or started; a mounted one is refused and asked again once its container stopped.
 */
export const volumeReturnZodModel = z.strictObject({ volume: volumeNameZodModel });
/** `found: false` when the Server holds neither it nor the volume. */
export const volumeReturnResultZodModel = z.strictObject({
    found: z.boolean(),
    sizeBytes: byteCountZodModel,
    sha256: z
        .string()
        .regex(/^[0-9a-f]{64}$/)
        .nullable(),
});
/**
 * Synced, frozen under a transient thaw timer, one FICLONE, thawed, made durable and renamed. Refused at 10 snapshots
 * or under 20% free on the volume filesystem.
 */
export const volumeSnapshotZodModel = z.strictObject({ volume: volumeNameZodModel, snapshot: volumeNameZodModel });
/** Writers' wait runs from freeze to thaw (0 unmounted). */
export const volumeSnapshotResultZodModel = z.strictObject({
    sizeBytes: byteCountZodModel,
    blockedMicroseconds: z.number().int().min(0),
});
export const volumeSnapshotDeleteZodModel = z.strictObject({ snapshot: volumeNameZodModel });
/** Grown to sizeBytes when that is larger. */
export const volumeCloneZodModel = z.strictObject({
    volume: volumeNameZodModel,
    snapshot: volumeNameZodModel,
    sizeBytes: byteCountZodModel,
    /** The volume it takes the place of, whose size is not counted beside its own; only for volume.cloneReplaces. */
    replaces: volumeNameZodModel.optional(),
});
export const volumeResultZodModel = z.strictObject({ sizeBytes: byteCountZodModel });

/**
 * One stage of a volume's copy to another Server: `live` sends it while its containers write, and again what changed
 * meanwhile; `final` sends what changed since, once they stopped; `whole` is both for one stopped throughout. The
 * receiver listens on its own wg0 address at `peerAddress`'s port and takes one connection from its address with the
 * token. `copy` is the same on both Servers and in every stage.
 */
export const volumesCopyZodModel = z.strictObject({
    copy: volumeNameZodModel,
    stage: z.enum(["live", "final", "whole"]),
    volume: volumeNameZodModel,
    direction: z.enum(["send", "receive"]),
    peer: serverNameZodModel,
    peerAddress: ipv4EndpointZodModel,
    sealedToken: sealedZodModel,
    sizeBytes: byteCountZodModel,
    /** The `AppVolume` that moves, which the receiver reports with the image; only for volume.copyAppVolume. */
    appVolume: volumeNameZodModel.optional(),
});
export type VolumesCopy = z.infer<typeof volumesCopyZodModel>;
/** Both sides report the same: the digest of what the stage's rounds carried, and the bytes of all and of the last. */
export const volumesCopyResultZodModel = z.strictObject({
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    rounds: z.number().int().min(1),
    bytes: byteCountZodModel,
    lastBytes: byteCountZodModel,
});

/** Password sign-in was kept on because no account has an SSH key. */
export const securityDesiredResultZodModel = z.strictObject({ sshPasswordKept: z.boolean() });
export const securityKeyRemovalResultZodModel = z.strictObject({ removed: z.number().int().min(0) });

/** A result's output is at most 65,536 characters, each at most 4 bytes, and its error 4,000. */
export const MAX_RESULT_BYTES = 320 * 1024;

/**
 * `data` is null except for kinds with a result of their own, which the control plane checks once it knows the item's
 * kind.
 */
export const agentResultZodModel = z.strictObject({
    workId: idZodModel,
    attempt: z.number().int().min(1),
    state: z.enum(["RUNNING", "SUCCEEDED", "FAILED", "RESTARTING", "ROLLED_BACK"]),
    output: z.string().max(65_536).nullable(),
    error: detailZodModel.nullable(),
    data: z
        .union([
            securityDesiredResultZodModel,
            securityKeyRemovalResultZodModel,
            meshConfigResultZodModel,
            volumeSnapshotResultZodModel,
            volumeReturnResultZodModel,
            volumeResultZodModel,
            volumesCopyResultZodModel,
            taskRunResultZodModel,
            buildRunResultZodModel,
            rebootResultZodModel,
        ])
        .nullable(),
});
