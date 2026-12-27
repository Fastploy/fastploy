import * as z from "zod";
import { buildCancelZodModel, buildRunResultZodModel, buildRunZodModel } from "./builds";
import type { AgentCapability } from "./capabilities";
import { idZodModel, revisionZodModel, timestampZodModel } from "./formats";
import { netConfigZodModel } from "./net";
import { proxyConfigZodModel } from "./proxy";
import { taskCancelZodModel, taskRunResultZodModel, taskRunZodModel, workloadsDesiredZodModel } from "./runtime";
import { storageCredentialsZodModel } from "./storage";
import {
    bundleApplyZodModel,
    cleanupZodModel,
    meshConfigResultZodModel,
    meshConfigZodModel,
    meshProbeZodModel,
    proxyUpgradeZodModel,
    rebootResultZodModel,
    rebootZodModel,
    registryGcZodModel,
    runtimeCheckZodModel,
    securityDesiredResultZodModel,
    securityDesiredZodModel,
    securityKeyRemovalResultZodModel,
    securityKeyRemovalZodModel,
    securityOperationZodModel,
    securityReportRequestZodModel,
    updateZodModel,
    volumeCloneZodModel,
    volumeCreateZodModel,
    volumeDeleteZodModel,
    volumeQuarantineZodModel,
    volumeResizeZodModel,
    volumeResultZodModel,
    volumeReturnResultZodModel,
    volumeReturnZodModel,
    volumeSnapshotDeleteZodModel,
    volumeSnapshotResultZodModel,
    volumeSnapshotZodModel,
    volumesCopyResultZodModel,
    volumesCopyZodModel,
} from "./work";

type KindSpec = {
    /** A desired-state document, with a revision; the other kinds are operations, without one. */
    document: boolean;
    /**
     * May still change until the work item that builds it passes review; the other kinds are frozen with protocol 1.
     */
    provisional: boolean;
    /** Null for kinds every protocol 1 Agent runs. A payload may need more (requiredCapabilities). */
    capability: AgentCapability | null;
    payload: z.ZodType;
    /** Kinds without one send `data: null`. */
    result?: z.ZodType;
};

/** Matches agent/internal/proto/v1/kinds.go; kinds.json holds both to one list. One entry per kind, alphabetical. */
export const AGENT_WORK_KINDS = {
    "build.cancel": { document: false, provisional: true, capability: "builds", payload: buildCancelZodModel },
    "build.run": {
        document: false,
        provisional: true,
        capability: "builds.scoped",
        payload: buildRunZodModel,
        result: buildRunResultZodModel,
    },
    "bundle.apply": { document: true, provisional: false, capability: "bundle", payload: bundleApplyZodModel },
    cleanup: { document: false, provisional: false, capability: "cleanup", payload: cleanupZodModel },
    "mesh.config": {
        document: true,
        provisional: true,
        capability: "mesh",
        payload: meshConfigZodModel,
        result: meshConfigResultZodModel,
    },
    "mesh.probe": { document: false, provisional: true, capability: "mesh.probe", payload: meshProbeZodModel },
    "net.config": { document: true, provisional: true, capability: "net", payload: netConfigZodModel },
    "proxy.config": { document: true, provisional: true, capability: "proxy", payload: proxyConfigZodModel },
    "proxy.upgrade": {
        document: false,
        provisional: true,
        capability: "proxy.upgrade",
        payload: proxyUpgradeZodModel,
    },
    reboot: {
        document: false,
        provisional: true,
        capability: "reboot",
        payload: rebootZodModel,
        result: rebootResultZodModel,
    },
    "registry.gc": { document: false, provisional: true, capability: "registry", payload: registryGcZodModel },
    "runtime.check": {
        document: false,
        provisional: true,
        capability: "runtime.check",
        payload: runtimeCheckZodModel,
    },
    "security.desired": {
        document: true,
        provisional: false,
        capability: null,
        payload: securityDesiredZodModel,
        result: securityDesiredResultZodModel,
    },
    "security.keyRemoval": {
        document: false,
        provisional: false,
        capability: "security.keyRemoval",
        payload: securityKeyRemovalZodModel,
        result: securityKeyRemovalResultZodModel,
    },
    "security.operation": {
        document: false,
        provisional: false,
        capability: null,
        payload: securityOperationZodModel,
    },
    "security.report": {
        document: false,
        provisional: false,
        capability: "security.report",
        payload: securityReportRequestZodModel,
    },
    "storage.credentials": {
        document: true,
        provisional: true,
        capability: "storage.credentials",
        payload: storageCredentialsZodModel,
    },
    "task.cancel": { document: false, provisional: true, capability: "tasks", payload: taskCancelZodModel },
    "task.run": {
        document: false,
        provisional: true,
        capability: "tasks",
        payload: taskRunZodModel,
        result: taskRunResultZodModel,
    },
    update: { document: false, provisional: false, capability: "update", payload: updateZodModel },
    "volume.clone": {
        document: false,
        provisional: true,
        capability: "volume.snapshots",
        payload: volumeCloneZodModel,
        result: volumeResultZodModel,
    },
    "volume.create": {
        document: false,
        provisional: true,
        capability: "volume.images",
        payload: volumeCreateZodModel,
        result: volumeResultZodModel,
    },
    "volume.delete": {
        document: false,
        provisional: true,
        capability: "volume.images",
        payload: volumeDeleteZodModel,
    },
    "volume.quarantine": {
        document: false,
        provisional: true,
        capability: "volume.images",
        payload: volumeQuarantineZodModel,
    },
    "volume.resize": {
        document: false,
        provisional: true,
        capability: "volume.images",
        payload: volumeResizeZodModel,
        result: volumeResultZodModel,
    },
    "volume.return": {
        document: false,
        provisional: true,
        capability: "volume.images",
        payload: volumeReturnZodModel,
        result: volumeReturnResultZodModel,
    },
    "volume.snapshot": {
        document: false,
        provisional: true,
        capability: "volume.snapshots",
        payload: volumeSnapshotZodModel,
        result: volumeSnapshotResultZodModel,
    },
    "volume.snapshotDelete": {
        document: false,
        provisional: true,
        capability: "volume.snapshots",
        payload: volumeSnapshotDeleteZodModel,
    },
    "volumes.copy": {
        document: false,
        provisional: true,
        capability: "volume.copy",
        payload: volumesCopyZodModel,
        result: volumesCopyResultZodModel,
    },
    "workloads.desired": {
        document: true,
        provisional: true,
        capability: "workloads",
        payload: workloadsDesiredZodModel,
    },
} as const satisfies Record<string, KindSpec>;

export type AgentWorkKind = keyof typeof AGENT_WORK_KINDS;

function workItemZodModel<K extends AgentWorkKind>(kind: K) {
    const spec: KindSpec = AGENT_WORK_KINDS[kind];
    return z.strictObject({
        id: idZodModel,
        kind: z.literal(kind),
        revision: spec.document ? revisionZodModel : z.null(),
        payload: AGENT_WORK_KINDS[kind].payload,
        deadline: timestampZodModel,
    });
}

type WorkItemZodModel = { [K in AgentWorkKind]: ReturnType<typeof workItemZodModel<K>> }[AgentWorkKind];

const workItemZodModels = (Object.keys(AGENT_WORK_KINDS) as AgentWorkKind[]).map((kind) => workItemZodModel(kind));

/** A document must carry a revision while an operation carries none. */
export const agentWorkZodModel = z.discriminatedUnion(
    "kind",
    workItemZodModels as [WorkItemZodModel, ...WorkItemZodModel[]],
);

export const agentWorkListZodModel = z.strictObject({ work: z.array(agentWorkZodModel).max(1000) });

export type AgentWorkItem = z.infer<typeof agentWorkZodModel>;
type SecurityDesired = z.infer<typeof securityDesiredZodModel>;
type SecurityOperation = z.infer<typeof securityOperationZodModel>;
type StorageCredentials = z.infer<typeof storageCredentialsZodModel>;
type TaskRun = z.infer<typeof taskRunZodModel>;
type VolumeClone = z.infer<typeof volumeCloneZodModel>;
type VolumesCopy = z.infer<typeof volumesCopyZodModel>;
type WorkloadsDesired = z.infer<typeof workloadsDesiredZodModel>;

/**
 * Its kind's, plus what its payload uses: blocking visitors needs security.blocking, blocking countries
 * security.countryRanges, a boot kernel choice kernel.choice, registry storage credentials registry, a volume or
 * snapshot binding volume.snapshots, a clone that replaces a volume volume.cloneReplaces, a copy that
 * names its Volume volume.copyAppVolume, and a WAL stream wal.streams.
 */
export function requiredCapabilities(item: AgentWorkItem): AgentCapability[] {
    const capability: AgentCapability | null = AGENT_WORK_KINDS[item.kind].capability;
    return [...(capability ? [capability] : []), ...payloadCapabilities(item)];
}

function payloadCapabilities({ kind, payload }: AgentWorkItem): AgentCapability[] {
    switch (kind) {
        case "security.desired":
            return blockingCapabilities(payload as SecurityDesired);
        case "security.operation":
            return (payload as SecurityOperation).action === "SET_BOOT_KERNEL" ? ["kernel.choice"] : [];
        case "storage.credentials":
            return (payload as StorageCredentials).registry ? ["registry"] : [];
        case "task.run":
            return (payload as TaskRun).spec.volumes.length > 0 ? ["volume.snapshots"] : [];
        case "volume.clone":
            return (payload as VolumeClone).replaces ? ["volume.cloneReplaces"] : [];
        case "volumes.copy":
            return (payload as VolumesCopy).appVolume ? ["volume.copyAppVolume"] : [];
        case "workloads.desired":
            return (payload as WorkloadsDesired).replicas.some((r) => r.walStream) ? ["wal.streams"] : [];
        default:
            return [];
    }
}

function blockingCapabilities({ blocking }: SecurityDesired): AgentCapability[] {
    if (!blocking) return [];
    return blocking.countries.length > 0 ? ["security.blocking", "security.countryRanges"] : ["security.blocking"];
}
