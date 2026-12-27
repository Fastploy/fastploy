import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { managedExtensionName } from "@/shared/model/postgres-database.model";
import { databaseTemplates } from "@/shared/templates/all.templates";
import { databaseVersionOfApp } from "@/shared/templates/database-versions";
import dataAccess from "../../adapters/db.client";
import zeeliVaultLinkService from "../../connections/zeeli-vault-link.service";
import { CryptoUtils } from "../../utils/crypto.utils";
import { EnvVarUtils } from "../../utils/env-var.utils";
import { type DesiredService, MANAGED_COLUMNS, type ManagedSettings } from "./file-desired-state.utils";
import type { CurrentService } from "./file-plan.utils";

const currentQuery = {
    include: {
        appPorts: { select: { port: true, protocol: true }, orderBy: [{ createdAt: "asc" }, { port: "asc" }] },
        publicPorts: {
            select: { port: true, publicPort: true, protocol: true, keepClientAddress: true },
            orderBy: [{ publicPort: "asc" }, { protocol: "asc" }],
        },
        domains: { select: { hostname: true, pathPrefix: true, port: true, domainId: true } },
        appBasicAuths: { select: { username: true, passwordVariable: true }, orderBy: { createdAt: "asc" } },
        appVolumes: {
            select: { id: true, containerMountPath: true, size: true, maxSize: true, sharedAccess: true },
            orderBy: { createdAt: "asc" },
        },
        cronJobs: { select: { name: true, schedule: true, command: true, timeoutMinutes: true, enabled: true } },
        backupPolicies: {
            where: { deletedAt: null, kind: { not: "VOLUME" } },
            select: {
                schedule: true,
                enabled: true,
                retentionMode: true,
                retentionCount: true,
                retentionDays: true,
                storageConnection: { select: { name: true } },
                kind: true,
            },
            orderBy: { createdAt: "desc" },
        },
        stackMemberships: {
            select: { managedFields: true, fileImage: true, stack: { select: { id: true, name: true } } },
            take: 1,
        },
        containerRegistryConnection: { select: { name: true } },
        deployments: {
            where: { status: "APPLIED" },
            orderBy: { sequence: "desc" },
            take: 1,
            select: { imageDigest: true },
        },
    },
} satisfies Pick<Prisma.AppFindManyArgs, "include">;

type StoredApp = Prisma.AppGetPayload<typeof currentQuery>;

class FileStateService {
    /** Previews are left out. */
    async current(environmentId: string, stackId: string, names: string[]): Promise<Map<string, CurrentService>> {
        const apps = await dataAccess.client.app.findMany({
            where: {
                environmentId,
                previewSourceAppId: null,
                OR: [{ name: { in: names } }, { stackMemberships: { some: { stackId } } }],
            },
            ...currentQuery,
        });
        return new Map(apps.map((app) => [app.name, toCurrent(app)]));
    }

    /** Apply refuses a plan whose Environment changed since, so nothing applies over changes nobody reviewed. */
    revision(current: Map<string, CurrentService>) {
        const sorted = [...current.values()].sort((a, b) => a.name.localeCompare(b.name));
        return createHash("sha256").update(JSON.stringify(sorted)).digest("base64url");
    }

    /** With a Zeeli Vault link they must exist there; otherwise in the App's own variables. */
    async missingSecrets(
        organizationId: string,
        environmentId: string,
        desired: DesiredService[],
        current: Map<string, CurrentService>,
        vaultLinked: boolean,
    ) {
        const vaultNames = vaultLinked
            ? new Set(await zeeliVaultLinkService.keyNames(organizationId, environmentId))
            : undefined;
        return desired
            .map(({ name, secrets }) => {
                const stored = current.get(name)?.variables ?? {};
                const has = (secret: string) => (vaultNames ? vaultNames.has(secret) : Object.hasOwn(stored, secret));
                return { service: name, names: secrets.filter((secret) => !has(secret)) };
            })
            .filter(({ names }) => names.length > 0);
    }
}

function recordedExtensions(managedFields?: string) {
    const fields = managedFields ? (JSON.parse(managedFields) as string[]) : [];
    return fields.flatMap((field) => {
        const name = managedExtensionName(field);
        return name ? [name] : [];
    });
}

function backupOf(backup: StoredApp["backupPolicies"][number] | undefined): CurrentService["backup"] {
    return (
        backup && {
            schedule: backup.schedule,
            ...(backup.retentionMode === "TIME"
                ? { retentionDays: backup.retentionDays ?? undefined }
                : { retentionCount: backup.retentionCount ?? undefined }),
            storage: backup.storageConnection.name,
            ...(backup.kind === "POSTGRES_PHYSICAL" ? { continuous: true as const } : {}),
            enabled: backup.enabled,
        }
    );
}

function versionOf(app: StoredApp): string | undefined {
    const template = databaseTemplates.find(({ templates }) => templates[0]?.appModel.appType === app.appType);
    return template && databaseVersionOfApp(template, app)?.value;
}

function toCurrent(app: StoredApp): CurrentService {
    const daily = app.backupPolicies.find(({ kind }) => kind !== "POSTGRES_PHYSICAL");
    const continuous = app.backupPolicies.find(({ kind }) => kind === "POSTGRES_PHYSICAL");
    const membership = app.stackMemberships[0];
    const settings = Object.fromEntries(MANAGED_COLUMNS.map((column) => [column, app[column]]));
    return {
        appId: app.id,
        name: app.name,
        appType: app.appType,
        // Build arguments are stored encrypted; the plan compares them in plain text.
        settings: {
            ...settings,
            dockerBuildArgs: app.dockerBuildArgs ? CryptoUtils.decrypt(app.dockerBuildArgs) : null,
        } as Required<ManagedSettings>,
        ports: app.appPorts.map(({ port, protocol }) => ({ port, protocol: protocol === "UDP" ? "UDP" : "TCP" })),
        exposures: app.publicPorts.map((exposure) => ({
            ...exposure,
            protocol: exposure.protocol === "UDP" ? "UDP" : "TCP",
        })),
        domains: app.domains
            .filter(({ domainId }) => domainId !== null)
            .map(({ hostname, pathPrefix, port }) => ({ hostname, pathPrefix, port })),
        generatedDomains: app.domains.filter(({ domainId }) => domainId === null).map(({ hostname }) => hostname),
        basicAuths: app.appBasicAuths,
        volumes: app.appVolumes,
        cronJobs: app.cronJobs,
        backup: backupOf(daily ?? continuous),
        continuousBackup: backupOf(continuous),
        extensions: recordedExtensions(membership?.managedFields),
        version: versionOf(app),
        publicAccess: app.publicDomain !== null,
        variables: EnvVarUtils.decrypt(app.encryptedVariables),
        fileImage: membership?.fileImage ?? null,
        unmanaged: {
            stopSignal: app.stopSignal,
            stopGracePeriodSeconds: app.stopGracePeriodSeconds,
            healthCheckStartIntervalSeconds: app.healthCheckStartIntervalSeconds,
        },
        stack: membership?.stack,
        registry: app.containerRegistryConnection?.name ?? null,
        imageDigest: app.deployments[0]?.imageDigest ?? null,
    };
}

const fileStateService = new FileStateService();
export default fileStateService;
