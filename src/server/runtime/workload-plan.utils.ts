import { createHash, randomBytes } from "node:crypto";
import type { AgentWorkloadsDesired } from "@/shared/agent-protocol/v1/runtime";
import type { Priority } from "./placement.utils";
import type { RuntimeSpec } from "./runtime-spec.utils";

/** A Replica's stable short ID, which names its container, logs and terminal (`[a-z0-9][a-z0-9-]{0,62}`). */
export const newReplicaId = () => `r${randomBytes(6).toString("hex")}`;

export type PlanReplica = {
    id: string;
    appId: string;
    environmentId: string;
    role: ReplicaRole;
    desiredState: "RUN" | "DRAIN" | "STOP";
    priority: Exclude<Priority, "BUILD">;
    spec: RuntimeSpec;
    sealed: string;
    certificate?: PlanCertificate;
    /** Its Agent keeps the policy's WAL credential for it. */
    walStream?: string;
};

type PlanCertificate = {
    chain: string;
    fingerprint: string;
    /** Its key sealed to the Server, different each time. */
    seal(): string;
};

type ReplicaRole = AgentWorkloadsDesired["replicas"][number]["role"];

/** What a document's reader needs without its sealed keys. */
type PlanSummary = {
    revision: string;
    ownership: AgentWorkloadsDesired["ownership"];
    /** It holds nothing, so a Server that never kept one needs none. */
    empty: boolean;
};
/** `document` seals each served certificate's key, so only what is sent to the Server is built. */
export type WorkloadPlan = PlanSummary & { document(): AgentWorkloadsDesired };
/** `revision` hashes its content alone. */
type WorkloadContent = PlanSummary & { document(): Omit<AgentWorkloadsDesired, "generation"> };

type PlanOwnership = { workload: string; epoch: number };

/** A Volume that grows by itself up to `maxBytes`, by its handle. */
export type VolumeLimit = NonNullable<AgentWorkloadsDesired["volumes"]>[number];

export type PlanCronJob = {
    id: string;
    appId: string;
    environmentId: string;
    priority: Exclude<Priority, "BUILD">;
    schedule: string;
    command: string;
    spec: RuntimeSpec;
    sealed: string;
    timeoutSeconds: number;
    /** Its due times after it are this Server's. */
    since: Date;
};

export const cronWorkload = (jobId: string) => `cron:${jobId}`;

/** Without Volumes: they belong to the App's Replicas, which may hold them while the task runs. */
export function taskSpec(spec: RuntimeSpec, command: string, sealed: string | null) {
    return {
        ...spec,
        command: ["sh", "-c", command],
        args: null,
        sealed,
        startup: null,
        readiness: null,
        volumes: [] as [],
        preStop: null,
        imageMounts: null,
        certificate: null,
    };
}

const byKey =
    <T>(key: (item: T) => string) =>
    (a: T, b: T) =>
        key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0;

function servedCertificate(replica: PlanReplica, key: (certificate: PlanCertificate) => string) {
    const served = replica.spec.certificate;
    const certificate = replica.certificate;
    if (!served || !certificate) return null;
    return { path: served.path, chain: certificate.chain, sealedKey: key(certificate), reload: served.reload };
}

/**
 * The revision names each served certificate's key by its chain's SHA-256 rather than its sealed key, which differs
 * each time it is sealed, so the same Replicas give the same revision.
 */
export function workloadPlan(
    replicas: PlanReplica[],
    ownership: PlanOwnership[] = [],
    cronJobs: PlanCronJob[] = [],
    volumes: VolumeLimit[] = [],
): WorkloadContent {
    const document = (key: (certificate: PlanCertificate) => string): Omit<AgentWorkloadsDesired, "generation"> => ({
        replicas: replicas
            .toSorted((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
            .map((replica) => ({
                id: replica.id,
                app: replica.appId,
                environment: replica.environmentId,
                role: replica.role,
                priority: replica.priority,
                state: replica.desiredState,
                spec: { ...replica.spec, sealed: replica.sealed, certificate: servedCertificate(replica, key) },
                walStream: replica.walStream ? { policy: replica.walStream } : null,
            })),
        ownership: ownership
            .map(({ workload, epoch }) => ({ workload, epoch }))
            .toSorted(byKey(({ workload }) => workload)),
        cronJobs: cronJobs.toSorted(byKey(({ id }) => id)).map((job) => ({
            id: job.id,
            app: job.appId,
            environment: job.environmentId,
            priority: job.priority,
            schedule: job.schedule,
            command: job.command,
            spec: taskSpec(job.spec, job.command, job.sealed),
            timeoutSeconds: job.timeoutSeconds,
            since: job.since.toISOString(),
        })),
        ...(volumes.length > 0 ? { volumes: volumes.toSorted(byKey(({ volume }) => volume)) } : {}),
    });
    const unsealed = document(({ fingerprint }) => fingerprint);
    const hash = createHash("sha256").update(JSON.stringify(unsealed)).digest("hex");
    return {
        revision: `sha256:${hash}`,
        ownership: unsealed.ownership,
        empty: replicas.length === 0 && ownership.length === 0 && cronJobs.length === 0,
        document: () => document((certificate) => certificate.seal()),
    };
}

/**
 * The same content at another generation is another revision, so an Agent that applied a later generation can tell the
 * older document apart.
 */
export function withGeneration(content: WorkloadContent, generation: number): WorkloadPlan {
    const hash = createHash("sha256").update(`${content.revision}#${generation}`).digest("hex");
    return {
        ...content,
        revision: `sha256:${hash}`,
        document: () => ({ generation, ...content.document() }),
    };
}
