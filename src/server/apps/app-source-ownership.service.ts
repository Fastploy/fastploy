import type { Prisma } from "@prisma/client";
import * as z from "zod";
import { ServiceException } from "@/shared/model/service.exception.model";
import { sameImageRepository } from "@/shared/utils/image-reference.utils";
import dataAccess from "../adapters/db.client";
import { liveChanges } from "../utils/live-changes.utils";

/** Passed only by fastploy.yaml's own apply. */
export type WriteSource = { source: "stack" };

/** `keys` are the service keys that write it back, when they differ from `fileKey`. */
type FileField = [subject: string, plural: boolean, fileKey: string, keys?: string[]];

const SOURCE: FileField = ["This App's source", false, "image or build", ["image", "build"]];
const BUILD: FileField = ["The build settings", true, "build"];
// The file's command and args set both columns together, so writing either writes both.
const ENTRYPOINT: FileField = ["The entrypoint", false, "command", ["command", "args"]];
const COMMAND: FileField = ["The start command", false, "args", ["args", "command"]];
// A fixed number of Replicas and autoscaling replace each other, so writing either writes both.
const AUTOSCALE: FileField = ["Autoscaling", false, "autoscale", ["autoscale", "replicas"]];
const RESOURCES: FileField = ["CPU and memory", false, "resources"];
const HEALTH_CHECK: FileField = ["The health check", false, "healthcheck"];
const PRE_DEPLOY: FileField = ["The pre-deploy command", false, "predeploy"];
const VAULT_KEYS: FileField = ["The Zeeli Vault keys", true, "secrets"];
const POOLER: FileField = ["Connection pooling", false, "pooler"];
const REGISTRY: FileField = ["The registry", false, "registry"];
const TRAFFIC: FileField = ["Traffic protection", false, "traffic"];

/** In the file's words, never the column's. */
const FILE_FIELDS: Record<string, FileField> = {
    sourceType: SOURCE,
    buildMethod: SOURCE,
    gitUrl: SOURCE,
    gitBranch: SOURCE,
    githubAppInstallationId: SOURCE,
    githubRepositoryId: SOURCE,
    githubRepositoryOwner: SOURCE,
    githubRepositoryName: SOURCE,
    containerImageSource: ["The image", false, "image"],
    containerRegistryConnectionId: REGISTRY,
    containerRegistryUsername: REGISTRY,
    rootDirectory: BUILD,
    dockerfilePath: BUILD,
    dockerBuildContext: BUILD,
    dockerBuildTarget: BUILD,
    dockerBuildArgs: BUILD,
    buildVariableNames: ["The variables used at build", true, "build.env"],
    entrypoint: ENTRYPOINT,
    startCommand: COMMAND,
    replicas: ["Replicas", true, "replicas", ["replicas", "autoscale"]],
    autoscalingEnabled: AUTOSCALE,
    autoscalingMinReplicas: AUTOSCALE,
    autoscalingMaxReplicas: AUTOSCALE,
    autoscalingCpuUtilization: AUTOSCALE,
    cpuReservation: RESOURCES,
    memoryReservation: RESOURCES,
    cpuLimit: RESOURCES,
    memoryLimit: RESOURCES,
    healthChechHttpGetPath: HEALTH_CHECK,
    healthCheckHttpPort: HEALTH_CHECK,
    healthCheckTcpPort: HEALTH_CHECK,
    healthCheckCommand: HEALTH_CHECK,
    healthCheckPeriodSeconds: HEALTH_CHECK,
    healthCheckTimeoutSeconds: HEALTH_CHECK,
    healthCheckFailureThreshold: HEALTH_CHECK,
    healthCheckStartPeriodSeconds: HEALTH_CHECK,
    preDeployCommand: PRE_DEPLOY,
    preDeployBackup: PRE_DEPLOY,
    vaultSelection: VAULT_KEYS,
    vaultKeys: VAULT_KEYS,
    connectionPooling: POOLER,
    connectionPoolSize: POOLER,
    protection: ["This App's protection", false, "protection"],
    rateLimit: TRAFFIC,
    rateLimitAverage: TRAFFIC,
    rateLimitPeriod: TRAFFIC,
    rateLimitBurst: TRAFFIC,
    rateLimitConcurrent: TRAFFIC,
    allowedAddresses: TRAFFIC,
    securityHeaders: TRAFFIC,
    appPorts: ["Ports", true, "ports", ["port", "ports"]],
    domains: ["Domains", true, "domains"],
    publicPorts: ["TCP/UDP ports", true, "expose"],
    appVolumes: ["Volumes", true, "volumes"],
    cronJobs: ["Cron jobs", true, "cronJobs"],
    backupPolicy: ["This database's backups", true, "backup"],
    publicAccess: ["Public access", false, "public"],
};

function fileField(field: string): FileField {
    if (field.startsWith("env.")) return [field.slice("env.".length), false, "env"];
    if (field.startsWith("extensions."))
        return [`The ${field.slice("extensions.".length)} extension`, false, "extensions"];
    return FILE_FIELDS[field] ?? ["This setting", false, field];
}

export function fileKeysOf(field: string): string[] {
    if (field.startsWith("env.") || field.startsWith("extensions.")) return [field];
    const known = FILE_FIELDS[field];
    return known ? (known[3] ?? [known[2]]) : [];
}

function fileLockMessage(field: string, stack: string): string {
    const [subject, plural, fileKey] = fileField(field);
    return `${subject} ${plural ? "are" : "is"} managed by fastploy.yaml in Stack ${stack}. Change ${fileKey} in the file instead.`;
}

class AppSourceOwnershipService {
    async assertVolumeEditable(
        client: Prisma.TransactionClient,
        changes: Prisma.AppVolumeUncheckedCreateInput | Prisma.AppVolumeUncheckedUpdateInput,
    ) {
        if (typeof changes.id !== "string") return;
        const stored = await client.appVolume.findUnique({ where: { id: changes.id } });
        if (!stored?.stackVolumeName) return;
        for (const field of ["containerMountPath", "readOnly", "stackVolumeName", "sharedVolumeId"] as const) {
            if (changes[field] !== undefined && changes[field] !== stored[field])
                throw new ServiceException(
                    "This Volume's mount settings are managed by Compose. Edit the Stack draft instead.",
                );
        }
    }

    /**
     * Except while the App or its Project is being deleted: no apply will restore it, and a schedule whose last Backup
     * cannot succeed must not hold the deletion.
     */
    async assertBackupsEditable(client: Prisma.TransactionClient, appId: string, kind: string) {
        if (kind === "VOLUME") return;
        const deleting = await client.app.count({
            where: {
                id: appId,
                OR: [{ deletionStatus: { not: null } }, { project: { deletionRequestedAt: { not: null } } }],
            },
        });
        if (deleting > 0) return;
        await this.assertUnmanaged(client, appId, ["backupPolicy"]);
    }

    async assertProtectionEditable(client: Prisma.TransactionClient, appId: string) {
        await this.assertUnmanaged(client, appId, ["protection"]);
    }

    /** The file's next apply writes its values again and clears the list. */
    async override(appId: string, fields: string[]): Promise<string[]> {
        const membership = await dataAccess.client.stackMember.findFirst({
            where: { appId, stack: { configurationMode: "FILE" } },
            select: { id: true, stackId: true, managedFields: true, overriddenFields: true },
        });
        if (!membership) throw new ServiceException("This App does not follow a fastploy.yaml.");
        const managed = new Set(parseManaged(membership.managedFields));
        const unknown = fields.filter((field) => !managed.has(field));
        if (unknown.length)
            throw new ServiceException(`fastploy.yaml does not set ${unknown.join(", ")} for this App.`);
        const overridden = [...new Set([...parseManaged(membership.overriddenFields), ...fields])].sort();
        try {
            await dataAccess.client.stackMember.update({
                where: { id: membership.id },
                data: { overriddenFields: JSON.stringify(overridden) },
            });
        } finally {
            liveChanges.publish({ topic: "app", id: appId });
            liveChanges.publish({ topic: "stack", id: membership.stackId });
        }
        return overridden;
    }

    /** The next push would undo such a change, so it is refused unless someone overrode it. */
    async assertUnmanaged(
        client: Prisma.TransactionClient,
        appId: string,
        fields: string[],
        source?: WriteSource,
    ): Promise<void> {
        if (source?.source === "stack" || fields.length === 0) return;
        const membership = await client.stackMember.findFirst({
            where: { appId, stack: { configurationMode: "FILE" } },
            select: { managedFields: true, overriddenFields: true, stack: { select: { name: true } } },
        });
        if (!membership) return;
        const managed = lockedFields(membership);
        const field = fields.find((name) => managed.has(name));
        if (field) throw new ServiceException(fileLockMessage(field, membership.stack.name));
    }

    /** The image's tag and digest stay open, as CI deploys them. */
    async assertEditable(client: Prisma.TransactionClient, appId: string, changes: Prisma.AppUncheckedUpdateInput) {
        const membership = await client.stackMember.findFirst({
            where: { appId, stack: { configurationMode: "FILE" } },
            include: { app: true, stack: { select: { name: true } } },
        });
        if (!membership) return;
        const managed = lockedFields(membership);
        const stored = new Map(Object.entries(membership.app));
        const fileImage = membership.fileImage ?? membership.app.containerImageSource;
        for (const [field, value] of Object.entries(changes)) {
            if (value === undefined || !managed.has(field) || stillAllowed(field, value, fileImage)) continue;
            if (JSON.stringify(stored.get(field) ?? null) !== JSON.stringify(value ?? null))
                throw new ServiceException(fileLockMessage(field, membership.stack.name));
        }
    }
}

export function parseManaged(managedFields: string): string[] {
    return z.array(z.string()).parse(JSON.parse(managedFields));
}

function lockedFields(membership: { managedFields: string; overriddenFields: string }) {
    const overridden = new Set(parseManaged(membership.overriddenFields));
    return new Set(parseManaged(membership.managedFields).filter((field) => !overridden.has(field)));
}

function stillAllowed(field: string, value: unknown, fileImage: string | null) {
    if (field === "dockerBuildArgs") return value === null;
    return field === "containerImageSource" && !!fileImage && sameImageRepository(String(value), fileImage);
}

export default new AppSourceOwnershipService();
