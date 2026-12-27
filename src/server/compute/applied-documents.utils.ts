import type { Prisma } from "@prisma/client";
import type { AGENT_KEPT_DOCUMENTS } from "@/shared/agent-protocol/v1/hello";

type KeptDocument = (typeof AGENT_KEPT_DOCUMENTS)[number];

/** The column with the revision a Server last applied of each document its Agent keeps. */
export const APPLIED_REVISION = {
    "security.desired": "securityAppliedRevision",
    "mesh.config": "meshAppliedRevision",
    "workloads.desired": "workloadsAppliedRevision",
    "net.config": "netAppliedRevision",
    "proxy.config": "proxyAppliedRevision",
    "storage.credentials": "storageAppliedRevision",
} as const satisfies Record<KeptDocument, keyof Prisma.ComputeNodeUpdateInput>;

/**
 * What a document counts as applied at that the Server lost, or that another replaced before the Server answered for it:
 * no revision a document has, so even an empty one is sent again, which a Server that never applied any does not get.
 */
export const LOST_REVISION = "lost";

export const isKeptDocument = (kind: string): kind is KeptDocument => kind in APPLIED_REVISION;
