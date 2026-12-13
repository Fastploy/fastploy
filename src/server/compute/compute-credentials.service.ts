import { createHash } from "node:crypto";
import type { ComputeCredential } from "@prisma/client";
import { type AgentStorageCredentials, storageKeyZodModel } from "@/shared/agent-protocol/v1/storage";
import { dateFormat } from "@/shared/format/date";
import { mapConcurrent } from "@/shared/utils/concurrency.utils";
import dataAccess from "../adapters/db.client";
import alertService, { computeSubjectName } from "../alerts/alert.service";
import backupPolicyUtils from "../backups/backup-policy.utils";
import netConfigService from "../runtime/net-config.service";
import { LEASE_MS } from "../runtime/server-loss.utils";
import { CryptoUtils } from "../utils/crypto.utils";
import { eachApart } from "../utils/pass.utils";
import { AgeSealUtils } from "./age-seal.utils";
import computeRegistryService, { REGISTRY_IMAGE, REGISTRY_PORT } from "./compute-registry.service";
import computeStorageService, { type ComputeStorage } from "./compute-storage.service";
import {
    describeConsumers,
    expiringSoon,
    type MintedCredential,
    mayHoldBucketKey,
    registryPrefix,
    rotationDue,
    type StorageConsumer,
    storageRevision,
    walCredentialPrefix,
} from "./compute-storage.utils";
import { signalNodeWork } from "./node-work-signal.utils";

const COMPUTE_CONCURRENCY = 4;
const MAX_ERROR_LENGTH = 500;
const REGISTRY_SUBJECT = "registry";

type HeldConsumer = Extract<StorageConsumer, "REGISTRY" | "WAL">;

type CredentialTarget = {
    consumer: HeldConsumer;
    subject: string;
    appId: string | null;
    serverId: string;
    prefix: string;
    storage: ComputeStorage;
};

type ServerChoice = {
    id: string;
    roles: string[];
    schedulable: boolean;
    capabilities: string[] | null;
    renewedAt: Date | null;
};

const canRunRegistry = ({ roles, schedulable }: ServerChoice) =>
    roles.includes("build") || (roles.includes("general") && schedulable);

/**
 * The current Server stays while it is not lost, so the choice stays put. The registry keeps nothing of its own, so a
 * lost Server's registry starts again on another one.
 */
function registryServer(servers: ServerChoice[], current: string | undefined, now: Date): string | undefined {
    const held = servers.find(({ id }) => id === current);
    const lost = !held?.capabilities && (!held?.renewedAt || now.getTime() - held.renewedAt.getTime() > LEASE_MS);
    if (held && canRunRegistry(held) && !lost) return held.id;
    const eligible = servers.filter((server) => canRunRegistry(server) && server.capabilities?.includes("registry"));
    return (eligible.find(({ roles }) => roles.includes("build")) ?? eligible[0])?.id ?? (held && current);
}

/** Enrollment keeps the address with the mesh's prefix (`10.255.244.1/24`), which a host name never carries. */
const registryHostOf = (meshAddress: string | null | undefined) => {
    const address = meshAddress?.split("/")[0];
    return address ? `${address}:${REGISTRY_PORT}` : null;
};

/** A bucket's own key reaches the whole bucket, so it goes only to production databases. */
async function wantedTargets(
    compute: { id: string; organizationId: string },
    existing: ComputeCredential[],
    now: Date,
): Promise<CredentialTarget[]> {
    const rows = await dataAccess.client.computeNode.findMany({
        where: { computeId: compute.id, status: "ACTIVE", sealingPublicKey: { not: null }, revokedAt: null },
        select: {
            id: true,
            roles: true,
            schedulable: true,
            agentSessions: { where: { closedAt: null }, select: { capabilities: true }, take: 1 },
            lease: { select: { renewedAt: true } },
        },
        orderBy: { createdAt: "asc" },
    });
    const servers = rows.map(({ agentSessions: [session], lease, ...server }) => ({
        ...server,
        capabilities: session?.capabilities ?? null,
        renewedAt: lease?.renewedAt ?? null,
    }));
    const targets: CredentialTarget[] = [];
    const current = existing.find(({ consumer }) => consumer === "REGISTRY")?.serverId;
    const registryOn = registryServer(servers, current, now);
    const registryStorage = registryOn
        ? await computeStorageService.forRegistry(compute.id, compute.organizationId)
        : undefined;
    if (registryOn && registryStorage)
        targets.push({
            consumer: "REGISTRY",
            subject: REGISTRY_SUBJECT,
            appId: null,
            serverId: registryOn,
            prefix: registryPrefix(compute.organizationId, compute.id),
            storage: registryStorage,
        });
    const policies = await dataAccess.client.backupPolicy.findMany({
        where: {
            computeId: compute.id,
            kind: "POSTGRES_PHYSICAL",
            enabled: true,
            deletedAt: null,
            appId: { not: null },
        },
        select: {
            id: true,
            appId: true,
            storageConnection: true,
            app: {
                select: {
                    previewSourceAppId: true,
                    environment: { select: { type: true } },
                    replicaRows: {
                        where: { role: "APP", desiredState: "RUN" },
                        select: { serverId: true },
                        take: 1,
                    },
                },
            },
            walStreams: { select: { serverId: true } },
        },
        orderBy: { id: "asc" },
    });
    const sealable = new Set(servers.map(({ id }) => id));
    for (const policy of policies) {
        const storage = computeStorageService.forConnection(policy.storageConnection);
        if (!policy.app || !storage) continue;
        if (storage.scoping === "KEY" && !mayHoldBucketKey(policy.app)) continue;
        // A Server the database moved away from uploads its spool until its handover passed, which needs a credential.
        const streamServers = new Set([
            ...policy.app.replicaRows.map(({ serverId }) => serverId),
            ...policy.walStreams.map(({ serverId }) => serverId),
        ]);
        for (const serverId of [...streamServers].filter((id) => sealable.has(id)).sort())
            targets.push({
                consumer: "WAL",
                subject: policy.id,
                appId: policy.appId,
                serverId,
                prefix: walCredentialPrefix(backupPolicyUtils.walPrefix(compute.organizationId, policy.id)),
                storage,
            });
    }
    return targets;
}

function heldCredential(credential: { mintedAt: Date | null; expiresAt: Date | null; heldExpiresAt: Date | null }) {
    const { mintedAt, expiresAt, heldExpiresAt } = credential;
    if (!mintedAt || !expiresAt || !heldExpiresAt) return { mintedAt: null, expiresAt: null };
    return {
        mintedAt: new Date(heldExpiresAt.getTime() - (expiresAt.getTime() - mintedAt.getTime())),
        expiresAt: heldExpiresAt,
    };
}

/** A policy's WAL stream can run on two Servers while one hands over. */
const keyOf = ({ consumer, subject, serverId }: { consumer: string; subject: string; serverId: string }) =>
    `${consumer}/${subject}@${serverId}`;

function isDue(target: CredentialTarget, row: ComputeCredential | undefined, force: boolean, now: Date) {
    if (force || !row?.encryptedCredential || row.error || rotationDue(row, now)) return true;
    return row.storageRevision !== revisionOf(target);
}

const revisionOf = (target: CredentialTarget) => storageRevision({ ...target.storage, prefix: target.prefix });

type RegistryRun = { image: string; key: string; redeployedAt: Date | null };

/**
 * Without their keys: a credential minted again, a new registry image or key, or the operator's redeploy changes it.
 */
function documentRevision(rows: ComputeCredential[], registry: RegistryRun | undefined) {
    const fields = rows.map(({ id, consumer, subject, prefix, storageRevision, mintedAt, expiresAt }) => [
        id,
        consumer,
        subject,
        prefix,
        storageRevision,
        mintedAt?.toISOString(),
        expiresAt?.toISOString() ?? null,
    ]);
    const run = registry && [
        registry.image,
        createHash("sha256").update(registry.key).digest("hex"),
        registry.redeployedAt?.toISOString() ?? null,
    ];
    return `sha256:${createHash("sha256")
        .update(JSON.stringify(run ? [fields, run] : fields))
        .digest("hex")}`;
}

/**
 * Each consumer gets a credential for its own prefix only. R2 credentials live 72 hours and are minted again every 12,
 * so they ride out a control-plane outage of up to three days.
 */
class ComputeCredentialsService {
    async deliver(computeId: string, { force = false, now = new Date() } = {}): Promise<string[]> {
        const compute = await dataAccess.client.compute.findUniqueOrThrow({
            where: { id: computeId },
            select: { id: true, organizationId: true },
        });
        const existing = await dataAccess.client.computeCredential.findMany({ where: { computeId } });
        const wanted = await wantedTargets(compute, existing, now);
        const rows = new Map(existing.map((row) => [keyOf(row), row]));
        const failed: string[] = [];
        const changed = new Set<string>();
        for (const target of wanted) {
            const row = rows.get(keyOf(target));
            if (!isDue(target, row, force, now)) continue;
            const error = await this.mintOne(computeId, target, now);
            if (error) failed.push(`${keyOf(target)}: ${error}`);
            else changed.add(target.serverId);
        }
        const wantedKeys = new Set(wanted.map(keyOf));
        const gone = existing.filter((row) => !wantedKeys.has(keyOf(row)));
        if (gone.length) {
            await dataAccess.client.computeCredential.deleteMany({ where: { id: { in: gone.map(({ id }) => id) } } });
            for (const { serverId } of gone) changed.add(serverId);
        }
        for (const serverId of changed) signalNodeWork(serverId);
        await this.publishRegistryHost(computeId);
        return failed;
    }

    async followRegistries(now = new Date()): Promise<void> {
        const computes = await dataAccess.client.compute.findMany({
            where: { generation: { gte: 2 }, status: { not: "DECOMMISSIONING" } },
            select: { id: true, organizationId: true },
        });
        await eachApart(
            computes,
            COMPUTE_CONCURRENCY,
            ({ id }) => `[Credentials] The registry of Compute ${id} was not moved.`,
            async (compute) => {
                const existing = await dataAccess.client.computeCredential.findMany({
                    where: { computeId: compute.id },
                });
                const held = existing.find(({ consumer }) => consumer === "REGISTRY")?.serverId;
                const wanted = (await wantedTargets(compute, existing, now)).find(
                    ({ consumer }) => consumer === "REGISTRY",
                );
                if (wanted?.serverId === held) return;
                const failed = await this.deliver(compute.id, { now });
                if (failed.length) console.warn("[Credentials] Registry not moved", compute.id, failed);
            },
        );
    }

    async rotate(now = new Date()): Promise<void> {
        await this.renew({ now });
        await this.alertExpiring(now);
    }

    /** A Storage Connection's new keys or role make each credential minted with the old ones due. */
    async renew({ now = new Date(), organizationId }: { now?: Date; organizationId?: string } = {}): Promise<void> {
        const computes = await dataAccess.client.compute.findMany({
            where: { generation: { gte: 2 }, status: { not: "DECOMMISSIONING" }, organizationId },
            select: { id: true },
        });
        await mapConcurrent(computes, COMPUTE_CONCURRENCY, ({ id }) =>
            this.deliver(id, { now }).then(
                (failed) => {
                    if (failed.length) console.warn("[Credentials] Not minted", id, failed);
                },
                (error: unknown) => console.warn("[Credentials] Rotation failed", id, error),
            ),
        );
    }

    /** Usually the Server cannot be reached to take the new document. */
    async alertExpiring(now = new Date()): Promise<void> {
        const credentials = await dataAccess.client.computeCredential.findMany({
            where: { heldExpiresAt: { not: null }, compute: { status: { not: "DECOMMISSIONING" } } },
            select: {
                computeId: true,
                consumer: true,
                mintedAt: true,
                expiresAt: true,
                heldExpiresAt: true,
                error: true,
                compute: { select: { name: true, organizationId: true } },
            },
            orderBy: { heldExpiresAt: "asc" },
        });
        const byCompute = Map.groupBy(
            credentials.filter((credential) => expiringSoon(heldCredential(credential), now)),
            ({ computeId }) => computeId,
        );
        await alertService.reconcile(
            "COMPUTE_CREDENTIALS_EXPIRING",
            Array.from(byCompute.values(), (expiring) => {
                const [first] = expiring as [(typeof expiring)[number]];
                const reason = expiring.find(({ error }) => error)?.error;
                return {
                    organizationId: first.compute.organizationId,
                    kind: "COMPUTE_CREDENTIALS_EXPIRING" as const,
                    subjectId: first.computeId,
                    subjectName: computeSubjectName(first.compute.name),
                    path: `/compute/${first.computeId}`,
                    computeId: first.computeId,
                    detail: `Fastploy could not renew this Compute's storage credentials. The first expires at ${dateFormat("UTC").formatDateTime(first.heldExpiresAt)}; after that ${describeConsumers(expiring)} can no longer reach storage.${reason ? `\n${reason}` : ""}`,
                };
            }),
        );
    }

    /** The revision names the credentials without their keys, so sealing them again changes nothing. */
    async desiredFor(server: { id: string; sealingPublicKey: string | null }) {
        const recipient = server.sealingPublicKey;
        if (!recipient) return undefined;
        const rows = await dataAccess.client.computeCredential.findMany({
            where: { serverId: server.id, encryptedCredential: { not: null } },
            orderBy: [{ consumer: "asc" }, { subject: "asc" }],
        });
        const storages = await this.locations(rows);
        const registryRow = rows.find(({ consumer, id }) => consumer === "REGISTRY" && storages.has(id));
        const registry = registryRow && (await this.registryRun(registryRow.computeId));
        const document: AgentStorageCredentials = {
            registry: registry
                ? {
                      image: registry.image,
                      sealedKey: AgeSealUtils.seal(recipient, Buffer.from(registry.key)).toString("base64"),
                      redeployedAt: registry.redeployedAt?.toISOString() ?? null,
                  }
                : null,
            credentials: rows.flatMap((row) => {
                const location = storages.get(row.id);
                if (!location || !row.encryptedCredential) return [];
                const key = JSON.parse(CryptoUtils.decrypt(row.encryptedCredential)) as unknown;
                return [
                    {
                        id: row.id,
                        consumer: row.consumer as HeldConsumer,
                        subject: row.subject,
                        ...location,
                        prefix: row.prefix,
                        expiresAt: row.expiresAt?.toISOString() ?? null,
                        sealedKey: AgeSealUtils.seal(
                            recipient,
                            Buffer.from(JSON.stringify(storageKeyZodModel.parse(key))),
                        ).toString("base64"),
                    },
                ];
            }),
        };
        return { revision: documentRevision(rows, registry), document };
    }

    async recordApplied(
        serverId: string,
        revision: string,
        held: { id: string; expiresAt: string | null }[],
    ): Promise<void> {
        await dataAccess.client.$transaction([
            dataAccess.client.computeNode.update({
                where: { id: serverId },
                data: { storageAppliedRevision: revision },
            }),
            ...held.map(({ id, expiresAt }) =>
                dataAccess.client.computeCredential.updateMany({
                    where: { id, serverId },
                    data: { heldExpiresAt: expiresAt ? new Date(expiresAt) : null },
                }),
            ),
        ]);
    }

    private async registryRun(computeId: string): Promise<RegistryRun> {
        const [key, compute] = await Promise.all([
            computeRegistryService.key(computeId),
            dataAccess.client.compute.findUniqueOrThrow({
                where: { id: computeId },
                select: { registryRedeployedAt: true },
            }),
        ]);
        return { image: REGISTRY_IMAGE, key, redeployedAt: compute.registryRedeployedAt };
    }

    private async publishRegistryHost(computeId: string) {
        const [compute, held] = await Promise.all([
            dataAccess.client.compute.findUniqueOrThrow({ where: { id: computeId }, select: { registryHost: true } }),
            dataAccess.client.computeCredential.findFirst({
                where: { computeId, consumer: "REGISTRY", encryptedCredential: { not: null } },
                select: { server: { select: { meshAddress: true } } },
            }),
        ]);
        const registryHost = registryHostOf(held?.server.meshAddress);
        if (compute.registryHost === registryHost) return;
        await dataAccess.client.compute.update({ where: { id: computeId }, data: { registryHost } });
        await netConfigService.publish(computeId);
    }

    private async locations(rows: ComputeCredential[]) {
        const located = new Map<string, Pick<ComputeStorage, "bucket" | "endpoint" | "region" | "pathStyle">>();
        if (rows.length === 0) return located;
        const compute = await dataAccess.client.compute.findUniqueOrThrow({
            where: { id: rows[0]?.computeId },
            select: { id: true, organizationId: true },
        });
        const targets = await wantedTargets(compute, rows, new Date());
        for (const row of rows) {
            const target = targets.find((candidate) => keyOf(candidate) === keyOf(row));
            if (!target || target.serverId !== row.serverId || revisionOf(target) !== row.storageRevision) continue;
            const { bucket, endpoint, region, pathStyle } = target.storage;
            located.set(row.id, { bucket, endpoint, region, pathStyle });
        }
        return located;
    }

    private async mintOne(computeId: string, target: CredentialTarget, now: Date): Promise<string | undefined> {
        const where = {
            computeId_consumer_subject_serverId: {
                computeId,
                consumer: target.consumer,
                subject: target.subject,
                serverId: target.serverId,
            },
        };
        const fields = {
            serverId: target.serverId,
            appId: target.appId,
            prefix: target.prefix,
            scoping: target.storage.scoping,
        };
        try {
            const credential: MintedCredential = await computeStorageService.mint(
                target.storage,
                target.consumer,
                target.subject,
                target.prefix,
                now.getTime(),
            );
            const minted = {
                ...fields,
                storageRevision: revisionOf(target),
                encryptedCredential: CryptoUtils.encrypt(
                    JSON.stringify({
                        accessKeyId: credential.accessKeyId,
                        secretAccessKey: credential.secretAccessKey,
                        sessionToken: credential.sessionToken ?? null,
                    }),
                ),
                mintedAt: now,
                expiresAt: credential.expiresAt ?? null,
                error: null,
                failedAt: null,
            };
            await dataAccess.client.computeCredential.upsert({
                where,
                create: { computeId, consumer: target.consumer, subject: target.subject, ...minted },
                update: minted,
            });
            return undefined;
        } catch (error) {
            const message = (error instanceof Error ? error.message : String(error)).slice(0, MAX_ERROR_LENGTH);
            // A credential that failed keeps the one its Server holds, which it uses until it expires.
            const failed = { error: message, failedAt: now };
            await dataAccess.client.computeCredential.upsert({
                where,
                create: { computeId, consumer: target.consumer, subject: target.subject, ...fields, ...failed },
                update: failed,
            });
            return message;
        }
    }
}

const computeCredentialsService = new ComputeCredentialsService();
export default computeCredentialsService;
