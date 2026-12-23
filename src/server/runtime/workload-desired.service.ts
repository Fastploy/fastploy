import type { Prisma } from "@prisma/client";
import dataAccess from "../adapters/db.client";
import { AgeSealUtils } from "../compute/age-seal.utils";
import { signalNodeWork } from "../compute/node-work-signal.utils";
import certificateService, { type IssuedCertificate } from "../domains/certificate.service";
import { covers } from "../domains/certificate-name.utils";
import { CryptoUtils } from "../utils/crypto.utils";
import { RecentCache } from "../utils/recent-cache.utils";
import { newestRolloutIds } from "./newest-rollout.utils";
import { environmentPriority } from "./placement.utils";
import { type RuntimeSpec, runtimeSpecHash } from "./runtime-spec.utils";
import volumeService from "./volume.service";
import {
    cronWorkload,
    type PlanCronJob,
    type PlanReplica,
    type WorkloadPlan,
    withGeneration,
    workloadPlan,
} from "./workload-plan.utils";

const replicaSelect = (serverId: string) =>
    ({
        id: true,
        appId: true,
        environmentId: true,
        role: true,
        desiredState: true,
        app: { select: { publicDomain: true, environment: { select: { type: true } } } },
        deployment: {
            select: {
                runtimeSpecHash: true,
                sealedArtifacts: { where: { serverId }, select: { hash: true } },
            },
        },
        backupPolicyId: true,
        runtimeSpecHash: true,
        sealedArtifact: { select: { hash: true } },
    }) satisfies Prisma.ReplicaSelect;

type ReplicaRow = Prisma.ReplicaGetPayload<{ select: ReturnType<typeof replicaSelect> }>;

/**
 * A spec is kept once per distinct spec; a Server's document is made whenever its work is made, so a new revision
 * reaches the Server only when it changed.
 */
class WorkloadDesiredService {
    async keepSpec(spec: RuntimeSpec): Promise<string> {
        const specHash = runtimeSpecHash(spec);
        await dataAccess.client.runtimeSpec.upsert({
            where: { specHash },
            create: { specHash, encryptedSpec: CryptoUtils.encrypt(JSON.stringify(spec)) },
            // The daily maintenance leaves it alone until the caller's row names it.
            update: { keptAt: new Date() },
        });
        return specHash;
    }

    async saveSpec(deploymentId: string, spec: RuntimeSpec): Promise<string> {
        const specHash = await this.keepSpec(spec);
        await dataAccess.client.appDeployment.update({
            where: { id: deploymentId },
            data: { runtimeSpecHash: specHash },
        });
        return specHash;
    }

    async specOf(deploymentId: string): Promise<RuntimeSpec | undefined> {
        const deployment = await dataAccess.client.appDeployment.findUnique({
            where: { id: deploymentId },
            select: { runtimeSpec: { select: { encryptedSpec: true } } },
        });
        const encrypted = deployment?.runtimeSpec?.encryptedSpec;
        return encrypted ? (JSON.parse(CryptoUtils.decrypt(encrypted)) as RuntimeSpec) : undefined;
    }

    /**
     * A Replica lacking a spec or a sealed bundle cannot run as its Deployment says, so it is left out (and stopped, if
     * it ran); so is one whose Volumes' images are not on this Server yet.
     */
    async desiredFor(serverId: string): Promise<WorkloadPlan> {
        const [rows, ownership, mountable] = await Promise.all([
            dataAccess.client.replica.findMany({ where: { serverId }, select: replicaSelect(serverId) }),
            // A workload a move takes away is in no document until this Server acknowledged one without it.
            dataAccess.client.workloadOwnership.findMany({
                where: { serverId, movingTo: null },
                select: { workload: true, epoch: true, since: true },
            }),
            volumeService.mountableOn(serverId),
        ]);
        const specs = await runtimeSpecs(rows.map(specHashOf));
        const planned = rows.flatMap((row) => {
            const replica = planReplica(row, specs);
            if (!replica) console.warn(`[Runtime] Replica ${row.id} has no runtime spec or sealed bundle to run.`);
            return replica?.spec.volumes.every(({ volume }) => mountable.has(volume)) ? [replica] : [];
        });
        const replicas = await this.withCertificates(serverId, planned, rows);
        const owned = ownership.map(({ workload, epoch }) => ({ workload, epoch }));
        const content = workloadPlan(replicas, owned, await this.cronJobsFor(serverId, ownership));
        return withGeneration(content, await this.generationOf(serverId, content.revision));
    }

    /** Every new document has a higher generation than the one before it. */
    private async generationOf(serverId: string, content: string): Promise<number> {
        const [raised] = await dataAccess.client.$queryRaw<{ generation: number }[]>`
            UPDATE "ComputeNode" SET "workloadsGeneration" = "workloadsGeneration" + 1, "workloadsContent" = ${content}
            WHERE "id" = ${serverId} AND "workloadsContent" IS DISTINCT FROM ${content}
            RETURNING "workloadsGeneration" AS "generation"`;
        if (raised) return raised.generation;
        const server = await dataAccess.client.computeNode.findUnique({
            where: { id: serverId },
            select: { workloadsGeneration: true },
        });
        return server?.workloadsGeneration ?? 1;
    }

    /**
     * A renewed certificate reaches the running server this way. One without an issued certificate, or on a Server
     * without a sealing key, is left out.
     */
    private async withCertificates(
        serverId: string,
        replicas: PlanReplica[],
        rows: ReplicaRow[],
    ): Promise<PlanReplica[]> {
        if (!replicas.some(({ spec }) => spec.certificate)) return replicas;
        const server = await dataAccess.client.computeNode.findUniqueOrThrow({
            where: { id: serverId },
            select: { computeId: true, sealingPublicKey: true },
        });
        const issued = await certificateService.issuedFor(server.computeId);
        const hostnames = new Map(rows.map(({ id, app }) => [id, app.publicDomain]));
        return replicas.flatMap((replica) => {
            if (!replica.spec.certificate) return [replica];
            const certificate = servedCertificate(issued, hostnames.get(replica.id) ?? null);
            if (!certificate?.chain || !certificate.fingerprint || !server.sealingPublicKey) {
                console.warn(`[Runtime] Replica ${replica.id} has no certificate to serve on this Server yet.`);
                return [];
            }
            const { chain, fingerprint } = certificate;
            const recipient = server.sealingPublicKey;
            const seal = () =>
                AgeSealUtils.seal(recipient, Buffer.from(certificateService.keyOf(certificate))).toString("base64");
            return [{ ...replica, certificate: { chain, fingerprint, seal } }];
        });
    }

    /** The others stay the Server's, paused. */
    private async cronJobsFor(
        serverId: string,
        ownership: { workload: string; since: Date }[],
    ): Promise<PlanCronJob[]> {
        const since = new Map(ownership.map(({ workload, since }) => [workload, since]));
        const ids = ownership.flatMap(({ workload }) => (workload.startsWith("cron:") ? [workload.slice(5)] : []));
        if (ids.length === 0) return [];
        const jobs = await dataAccess.client.appCronJob.findMany({
            where: { id: { in: ids }, enabled: true, app: { desiredState: { not: "STOPPED" }, deletionStatus: null } },
            select: {
                id: true,
                appId: true,
                schedule: true,
                command: true,
                timeoutMinutes: true,
                app: { select: { environmentId: true, environment: { select: { type: true } } } },
            },
        });
        const deployments = await currentDeployments([...new Set(jobs.map(({ appId }) => appId))], serverId);
        const specs = await runtimeSpecs([...deployments.values()].map(({ runtimeSpecHash }) => runtimeSpecHash));
        return jobs.flatMap((job) => {
            const deployment = deployments.get(job.appId);
            const spec = specs.get(deployment?.runtimeSpecHash ?? "");
            const sealed = deployment?.sealedArtifacts[0]?.hash;
            if (!spec || !sealed) return [];
            return [
                {
                    id: job.id,
                    appId: job.appId,
                    environmentId: job.app.environmentId,
                    priority: environmentPriority(job.app.environment.type),
                    schedule: job.schedule,
                    command: job.command,
                    spec,
                    sealed,
                    timeoutSeconds: job.timeoutMinutes * 60,
                    since: since.get(cronWorkload(job.id)) ?? new Date(0),
                },
            ];
        });
    }

    async recordApplied(serverId: string, revision: string): Promise<void> {
        await dataAccess.client.computeNode.update({
            where: { id: serverId },
            data: { workloadsAppliedRevision: revision },
        });
    }

    /** One whose document can't be built waits for its next pass, and the others, maybe another Compute's, get theirs. */
    async publish(serverIds: string[]): Promise<void> {
        const servers = await dataAccess.client.computeNode.findMany({
            where: { id: { in: serverIds } },
            select: { id: true, workloadsAppliedRevision: true },
        });
        for (const { id, workloadsAppliedRevision } of servers) {
            try {
                const { revision } = await this.desiredFor(id);
                if (revision !== workloadsAppliedRevision) signalNodeWork(id);
            } catch (error) {
                console.error(`[Runtime] Server ${id}'s workloads document was not built.`, error);
            }
        }
    }
}

async function currentDeployments(appIds: string[], serverId: string) {
    const rollouts = await dataAccess.client.rollout.findMany({
        where: { id: { in: await newestRolloutIds(dataAccess.client, appIds, "accepted") } },
        select: {
            appId: true,
            deployment: {
                select: {
                    runtimeSpecHash: true,
                    sealedArtifacts: { where: { serverId }, select: { hash: true } },
                },
            },
        },
    });
    return new Map(rollouts.map(({ appId, deployment }) => [appId, deployment]));
}

/**
 * The Compute's wildcard while it has none: its public access was just turned off, and its next Deployment serves no
 * certificate.
 */
function servedCertificate(issued: IssuedCertificate[], hostname: string | null) {
    return hostname
        ? issued.find(({ names }) => covers(names, hostname))
        : issued.find(({ computeWide }) => computeWide);
}

/** About every spec the Replicas of a few hundred Apps run, at a few kilobytes each. */
const CACHED_SPECS = 1000;
/** Decrypted specs by their hash, which names their content, so none goes stale. */
const specCache = new RecentCache<RuntimeSpec>(CACHED_SPECS);

/** Without those the database does not hold. */
async function runtimeSpecs(hashes: (string | null | undefined)[]): Promise<Map<string, RuntimeSpec>> {
    const specs = new Map<string, RuntimeSpec>();
    const missing = new Set<string>();
    for (const hash of hashes) {
        const spec = hash ? specCache.get(hash) : undefined;
        if (hash && spec) specs.set(hash, spec);
        else if (hash) missing.add(hash);
    }
    if (missing.size === 0) return specs;
    const stored = await dataAccess.client.runtimeSpec.findMany({ where: { specHash: { in: [...missing] } } });
    for (const { specHash, encryptedSpec } of stored) {
        const spec = JSON.parse(CryptoUtils.decrypt(encryptedSpec)) as RuntimeSpec;
        specs.set(specHash, spec);
        specCache.set(specHash, spec);
    }
    return specs;
}

/** A pooler and a WAL stream have no Deployment: each one's spec and configuration are its own. */
const ownSpec = ({ role }: { role: string }) => role === "POOLER" || role === "BACKUP";
const specHashOf = (row: ReplicaRow) => (ownSpec(row) ? row.runtimeSpecHash : row.deployment?.runtimeSpecHash);

function planReplica(row: ReplicaRow, specs: Map<string, RuntimeSpec>): PlanReplica | undefined {
    const role = row.role === "POOLER" || row.role === "BACKUP" ? row.role : "APP";
    const spec = specs.get(specHashOf(row) ?? "");
    const sealed = ownSpec(row) ? row.sealedArtifact?.hash : row.deployment?.sealedArtifacts[0]?.hash;
    if (!spec || !sealed || (role === "BACKUP" && !row.backupPolicyId)) return undefined;
    return {
        id: row.id,
        appId: row.appId,
        environmentId: row.environmentId,
        role,
        ...(role === "BACKUP" && row.backupPolicyId ? { walStream: row.backupPolicyId } : {}),
        desiredState: row.desiredState as PlanReplica["desiredState"],
        priority: environmentPriority(row.app.environment.type),
        spec,
        sealed,
    };
}

const workloadDesiredService = new WorkloadDesiredService();
export default workloadDesiredService;
