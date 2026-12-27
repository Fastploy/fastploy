import * as z from "zod";

/**
 * Features are gated on capabilities only, never on version strings or a 404. The list is closed and matches
 * agent/internal/proto/v1/capabilities.go; capabilities.json holds both to it. One line per capability, alphabetical.
 */
export const AGENT_CAPABILITIES = [
    "builds",
    "builds.scoped",
    "bundle",
    "cleanup",
    "kernel.choice",
    "mesh",
    "mesh.hub",
    "mesh.probe",
    "net",
    "proxy",
    "proxy.stopped",
    "proxy.upgrade",
    "reboot",
    "registry",
    "runtime.check",
    "runtime.streams",
    "security.blocking",
    "security.countryRanges",
    "security.keyRemoval",
    "security.report",
    "security.signinWatch",
    "storage.credentials",
    "tasks",
    "tasks.sidecarVolumes",
    "tasks.sidecars",
    "update",
    "volume.cloneReplaces",
    "volume.copy",
    "volume.images",
    "volume.snapshots",
    "volumes",
    "wal.streams",
    "workloads",
] as const;

export const agentCapabilityZodModel = z.enum(AGENT_CAPABILITIES);

export type AgentCapability = (typeof AGENT_CAPABILITIES)[number];
