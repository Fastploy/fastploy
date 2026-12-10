import type { AppDomain, Stack } from "@prisma/client";
import { managedExtensionField } from "@/shared/model/postgres-database.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import { databaseTemplates } from "@/shared/templates/all.templates";
import { mapConcurrent } from "@/shared/utils/concurrency.utils";
import dataAccess from "../../adapters/db.client";
import appService from "../../apps/app.service";
import appDeletionService from "../../apps/app-deletion.service";
import appTemplateService from "../../apps/app-template.service";
import { withPostgresMajor } from "../../apps/app-template.utils";
import appVariablesService from "../../apps/app-variables.service";
import connectionPoolerService from "../../apps/connection-pooler.service";
import postgresExtensionService from "../../apps/postgres-extension.service";
import publicDatabaseService from "../../apps/public-database.service";
import backupPolicyService from "../../backups/backup-policy.service";
import appDomainService from "../../domains/app-domain.service";
import appJobService from "../../jobs/app-job.service";
import netConfigService from "../../runtime/net-config.service";
import { type EnvVariables, EnvVarUtils } from "../../utils/env-var.utils";
import type { DesiredService, DomainSpec } from "./file-desired-state.utils";
import { type CurrentService, exposureKey, hasOnlyCredential, withKeptPublicPorts } from "./file-plan.utils";

type FileStack = Pick<Stack, "id" | "name" | "organizationId" | "projectId" | "environmentId" | "previewSourceStackId">;

/** The file writes what it manages; every other writer is refused. */
const FROM_FILE = { source: "stack" } as const;

type AppliedServices = { appIds: Map<string, string>; changed: Set<string> };

/**
 * Through the services the dashboard uses, so every rule they enforce applies. Nothing here deletes data unless asked
 * by name.
 */
class FileApplyService {
    async apply(
        stack: FileStack,
        desired: DesiredService[],
        current: Map<string, CurrentService>,
        changed: Set<string>,
        deleteOrphans: string[] = [],
    ): Promise<AppliedServices> {
        const appIds = new Map<string, string>();
        // A public port the file moves to another service is free before that one takes it.
        for (const service of desired.filter(({ name }) => changed.has(name))) {
            const existing = current.get(service.name);
            // One App at a time keeps the order of the plan: deletePublicPortById takes the App's lock.
            if (existing) await this.releaseExposures(existing.appId, service);
        }
        const ordered = [...desired].sort((a, b) => Number(a.appType === "APP") - Number(b.appType === "APP"));
        for (const [index, service] of ordered.entries()) {
            const existing = current.get(service.name);
            // Plan order: databases exist before the Apps that reference them, and two services at once could pick the
            // same generated domain.
            const appId = existing?.appId ?? (await this.create(stack, service));
            appIds.set(service.name, appId);
            if (existing && !changed.has(service.name)) {
                await this.remember(stack, service, appId, index);
                continue;
            }
            await this.update(stack, service, appId, existing);
            await this.remember(stack, service, appId, index);
        }
        // Once each is a member of the Stack, so a database's default Backups follow the file.
        const touched = ordered.filter(({ name }) => !current.has(name) || changed.has(name));
        await backupPolicyService.backUpNewApps(
            stack.organizationId,
            touched.flatMap(({ name }) => appIds.get(name) ?? []),
        );
        await this.releaseOrphans(stack, desired, deleteOrphans);
        // Preview services deploy with Preview variables, so new ones get theirs before deploying.
        if (stack.previewSourceStackId) await this.copyPreviewVariables(stack.previewSourceStackId, stack.id);
        return { appIds, changed };
    }

    /** Except those the file sets in `env`. */
    async copyPreviewVariables(sourceStackId: string, previewStackId: string) {
        const [sources, members] = await Promise.all([
            dataAccess.client.stackMember.findMany({
                where: { stackId: sourceStackId },
                select: { serviceName: true, app: { select: { encryptedPreviewVariables: true } } },
            }),
            dataAccess.client.stackMember.findMany({
                where: { stackId: previewStackId },
                select: {
                    serviceName: true,
                    appId: true,
                    managedFields: true,
                    app: { select: { encryptedVariables: true } },
                },
            }),
        ]);
        const previewVariables = new Map(
            sources.map(({ serviceName, app }) => [serviceName, app.encryptedPreviewVariables]),
        );
        await mapConcurrent(members, 4, async (member) => {
            const changes = lacking(
                EnvVarUtils.decrypt(previewVariables.get(member.serviceName)),
                EnvVarUtils.decrypt(member.app.encryptedVariables),
                member.managedFields,
            );
            if (Object.keys(changes).length) await appVariablesService.setValues(member.appId, changes);
        });
    }

    private async create(stack: FileStack, service: DesiredService): Promise<string> {
        if (service.appType !== "APP") return this.createDatabase(stack, service);
        const app = await appService.save(
            {
                name: service.name,
                projectId: stack.projectId,
                environmentId: stack.environmentId,
                appType: "APP",
                ...service.settings,
                variables: service.env,
            },
            false,
            undefined,
            FROM_FILE,
        );
        return app.id;
    }

    private async createDatabase(stack: FileStack, service: DesiredService) {
        const template = databaseTemplates.find(({ templates }) => templates[0].appModel.appType === service.appType);
        if (!template) throw new ServiceException(`Fastploy has no template for ${service.engine}.`);
        const submitted = withPostgresMajor(structuredClone(template), service.postgresMajor);
        submitted.templates[0].appModel.name = service.name;
        const [appId] = await appTemplateService.createAppFromTemplate(
            stack.projectId,
            stack.environmentId,
            submitted,
            {
                dataVolumeSize: service.dataVolumeSize,
            },
        );
        // So creating them restarts nothing.
        if (service.extensions?.length) await postgresExtensionService.enableAtNextDeploy(appId, service.extensions);
        return appId;
    }

    /** A new App got its settings and variables when it was created; a database from its template did not. */
    private async update(stack: FileStack, service: DesiredService, appId: string, existing?: CurrentService) {
        const createdWithSettings = !existing && service.appType === "APP";
        if (!createdWithSettings && Object.keys(service.settings).length > 0)
            await appService.save({ id: appId, ...service.settings }, false, undefined, FROM_FILE);
        await recordAccess(appId, existing);
        const variables = existing?.variables ?? {};
        if (!createdWithSettings && Object.entries(service.env).some(([name, value]) => variables[name] !== value))
            await appVariablesService.setValues(appId, service.env, "app", FROM_FILE);
        await this.reconcilePorts(appId, service);
        await this.reconcileAppDomains(stack, appId, service);
        await this.reconcileExposures(appId, service);
        await this.reconcilePassword(appId, service, existing);
        await this.reconcileVolumes(appId, service);
        await this.reconcileJobs(appId, service);
        await this.reconcileBackup(stack, appId, service);
        if (service.publicAccess !== undefined) await publicDatabaseService.setPublicState(appId, service.publicAccess);
    }

    private async reconcilePorts(appId: string, service: DesiredService) {
        if (!service.ports) return;
        const stored = await dataAccess.client.appPort.findMany({ where: { appId } });
        const key = ({ port, protocol }: { port: number; protocol: string }) => `${port}/${protocol}`;
        const storedKeys = new Set(stored.map(key));
        const wantedKeys = new Set(service.ports.map(key));
        for (const port of service.ports.filter((item) => !storedKeys.has(key(item)))) {
            // One at a time: it takes this App's lock anyway.
            await appService.savePort({ appId, port: port.port, protocol: port.protocol }, undefined, FROM_FILE);
        }
        const removed = stored.filter((item) => !wantedKeys.has(key(item)));
        // A changed `port:` takes the service's App domains along; without a TCP port they keep the one they use.
        const target = service.ports.find(({ protocol }) => protocol === "TCP")?.port;
        const routed = await dataAccess.client.appDomain.findMany({ where: { appId }, select: { port: true } });
        const routedPorts = new Set(routed.map(({ port }) => port));
        const routedRemoved = removed.filter(({ port }) => routedPorts.has(port)).map(({ port }) => port);
        if (target !== undefined && routedRemoved.length)
            await dataAccess.client.appDomain.updateMany({
                where: { appId, port: { in: routedRemoved } },
                data: { port: target },
            });
        for (const item of removed.filter(({ port }) => target !== undefined || !routedPorts.has(port))) {
            // One at a time: it takes this App's lock anyway.
            await appService.deletePortById(item.id, FROM_FILE);
        }
    }

    private async releaseExposures(appId: string, service: DesiredService) {
        if (!service.exposures) return;
        const stored = await dataAccess.client.appPublicPort.findMany({ where: { appId } });
        const wanted = new Set(withKeptPublicPorts(service.exposures, stored).map(exposureKey));
        for (const item of stored.filter((exposure) => !wanted.has(exposureKey(exposure)))) {
            // One at a time: it takes this App's lock anyway.
            await appService.deletePublicPortById(item.id, FROM_FILE);
        }
    }

    /** `apply` deleted the others before any service took them. */
    private async reconcileExposures(appId: string, service: DesiredService) {
        if (!service.exposures) return;
        const stored = await dataAccess.client.appPublicPort.findMany({ where: { appId } });
        for (const exposure of withKeptPublicPorts(service.exposures, stored)) {
            const found = stored.find((item) => exposureKey(item) === exposureKey(exposure));
            if (found?.port === exposure.port && found.keepClientAddress === exposure.keepClientAddress) continue;
            // One at a time: it takes this App's lock anyway.
            await appService.savePublicPort(
                { ...exposure, appId, ...(found && { id: found.id }) },
                undefined,
                FROM_FILE,
            );
        }
    }

    /** Generated domains are kept once assigned, unless the file says `public: false`. */
    private async reconcileAppDomains(stack: FileStack, appId: string, service: DesiredService) {
        const stored = await dataAccess.client.appDomain.findMany({ where: { appId } });
        if (service.domains) await this.reconcileDomainAppDomains(stack.organizationId, appId, service.domains, stored);
        if (service.generatedDomain === "assign" && stored.length === 0)
            await appDomainService.assignGeneratedDomain(stack.organizationId, appId, stack.name);
        if (service.generatedDomain === "remove")
            for (const item of stored)
                if (item.domainId === null && !listed(service, item.hostname))
                    // A removal deletes a certificate only when no other App domain uses it, so removals at once would
                    // each see the other and leave it behind.
                    await appDomainService.remove(item.id, FROM_FILE);
    }

    /** One whose port changed is saved again, so it keeps its other settings, such as its Cloudflare proxy. */
    private async reconcileDomainAppDomains(
        organizationId: string,
        appId: string,
        domains: DomainSpec[],
        stored: AppDomain[],
    ) {
        const key = ({ hostname, pathPrefix }: Pick<AppDomain, "hostname" | "pathPrefix">) =>
            `${hostname}${pathPrefix}`;
        for (const appDomain of domains) {
            const found = stored.find((item) => key(item) === key(appDomain));
            if (found?.port !== appDomain.port)
                // Save adds a port the App lacks, so two App domains on the same new port at once would both add it.
                await appDomainService.save(
                    organizationId,
                    { appId, ...appDomain, ...(found && { id: found.id }) },
                    FROM_FILE,
                );
        }
        const wanted = new Set(domains.map(key));
        for (const item of stored)
            if (item.domainId !== null && !wanted.has(key(item)))
                // A removal deletes a certificate only when no other App domain uses it, so removals at once would each
                // see the other and leave it behind.
                await appDomainService.remove(item.id, FROM_FILE);
    }

    private async reconcilePassword(appId: string, service: DesiredService, existing?: CurrentService) {
        const wanted = service.passwordProtection;
        if (!wanted || hasOnlyCredential(existing?.basicAuths ?? [], wanted)) return;
        await appService.setFileBasicAuth(appId, wanted.username, wanted.secret);
    }

    private async reconcileVolumes(appId: string, service: DesiredService) {
        const stored = await dataAccess.client.appVolume.findMany({ where: { appId }, orderBy: { createdAt: "asc" } });
        if (service.dataVolumeSize !== undefined && stored[0] && stored[0].size < service.dataVolumeSize)
            await appService.saveVolume({ ...stored[0], size: service.dataVolumeSize }, undefined, FROM_FILE);
        for (const volume of service.volumes ?? []) {
            const found = stored.find(({ containerMountPath }) => containerMountPath === volume.containerMountPath);
            if (found && found.size >= volume.size) continue;
            // One at a time: it takes this App's lock anyway.
            await appService.saveVolume(
                found
                    ? { ...found, size: volume.size }
                    : { appId, ...volume, readOnly: false, shareWithOtherApps: false },
                undefined,
                FROM_FILE,
            );
        }
    }

    private async reconcileJobs(appId: string, service: DesiredService) {
        if (!service.cronJobs) return;
        const stored = await dataAccess.client.appCronJob.findMany({ where: { appId } });
        for (const job of service.cronJobs) {
            const found = stored.find(({ name }) => name === job.name);
            // One at a time: it takes this App's lock anyway.
            await appJobService.save(appId, { ...job, ...(found ? { id: found.id } : {}) }, FROM_FILE);
        }
        for (const job of stored)
            if (!service.cronJobs.some(({ name }) => name === job.name))
                // One at a time: it takes this App's lock anyway.
                await appJobService.delete(appId, job.id, FROM_FILE);
    }

    /**
     * A schedule keeps its storage, so another storage starts a new schedule and then deletes the old one, whose
     * Backups stay restorable for a week.
     */
    private async reconcileBackup(stack: FileStack, appId: string, service: DesiredService) {
        const backup = service.backup;
        if (backup === undefined) return;
        if (backup === false) return this.turnBackupsOff(stack.organizationId, appId);
        const kind = backup.continuous ? "POSTGRES_PHYSICAL" : "DATABASE_LOGICAL";
        const [connections, existing, any] = await Promise.all([
            dataAccess.client.objectStorageConnection.findMany({
                where: { organizationId: stack.organizationId },
                select: { id: true, name: true },
            }),
            dataAccess.client.backupPolicy.findFirst({
                where: { appId, deletedAt: null, kind },
                orderBy: { createdAt: "desc" },
                select: { id: true, kind: true, storageConnectionId: true },
            }),
            dataAccess.client.backupPolicy.count({ where: { appId, deletedAt: null, kind: { not: "VOLUME" } } }),
        ]);
        // The default only starts a schedule; one that exists keeps what the dashboard set.
        if (backup.byDefault && any > 0) return;
        const storageConnectionId = backupStorage(connections, existing, backup, service.name).id;
        const kept = existing && existing.storageConnectionId === storageConnectionId;
        await backupPolicyService.save(stack.organizationId, {
            ...(kept ? { id: existing.id } : {}),
            appId,
            storageConnectionId,
            name: `${service.name} backups`,
            kind,
            schedule: backup.schedule,
            enabled: true,
            retentionMode: backup.retentionDays ? "TIME" : "COUNT",
            retentionCount: backup.retentionCount,
            retentionDays: backup.retentionDays,
        });
        // Only once the new schedule runs, so a database is never left without one.
        if (existing && !kept) await backupPolicyService.delete(stack.organizationId, existing.id);
    }

    private async turnBackupsOff(organizationId: string, appId: string) {
        const enabled = await dataAccess.client.backupPolicy.findMany({
            where: { appId, deletedAt: null, enabled: true, kind: { not: "VOLUME" } },
            select: { id: true },
        });
        for (const { id } of enabled) await backupPolicyService.setEnabled(organizationId, id, false);
    }

    /** These need the database running. */
    async prepareDatabase(appId: string, extensions: string[]) {
        const app = await appService.getExtendedForExecution(appId);
        if (app.appType === "APP") return;
        if (app.appType === "POSTGRES") {
            // CASCADE installs shared dependencies such as cube, so concurrent installs on one database could race on
            // them.
            for (const name of extensions) await postgresExtensionService.install(appId, name);
            if (app.connectionPooling) await connectionPoolerService.prepareDatabase(app);
        }
        await publicDatabaseService.apply(app);
    }

    /** The file's `image:` is kept so a tag CI deployed stays until it changes. */
    private async remember(stack: FileStack, service: DesiredService, appId: string, sortOrder: number) {
        const managedFields = JSON.stringify([
            ...Object.keys(service.settings),
            ...Object.keys(service.env).map((name) => `env.${name}`),
            ...MANAGED_LISTS.filter(([key]) => service[key] !== undefined).map(([, field]) => field),
            ...(managesBackups(service.backup) ? ["backupPolicy"] : []),
            ...(service.extensions ?? []).map(managedExtensionField),
            ...(service.publicAccess !== undefined ? ["publicAccess"] : []),
        ]);
        const fileImage = service.fileImage ?? null;
        await dataAccess.client.stackMember.upsert({
            where: { stackId_serviceName: { stackId: stack.id, serviceName: service.name } },
            create: { stackId: stack.id, serviceName: service.name, appId, sortOrder, managedFields, fileImage },
            update: { appId, sortOrder, managedFields, fileImage, overriddenFields: "[]" },
        });
    }

    /** Unless someone named them for deletion. */
    private async releaseOrphans(stack: FileStack, desired: DesiredService[], deleteOrphans: string[]) {
        const orphans = await dataAccess.client.stackMember.findMany({
            where: { stackId: stack.id, serviceName: { notIn: desired.map(({ name }) => name) } },
        });
        const toDelete = new Set(deleteOrphans);
        await mapConcurrent(orphans, 4, async (orphan) => {
            await dataAccess.client.stackMember.delete({ where: { id: orphan.id } });
            if (!toDelete.has(orphan.serviceName)) return;
            await appDeletionService.deleteById(orphan.appId, { allowStackManaged: true });
        });
        if (orphans.length > 0) await netConfigService.publishForEnvironment(stack.environmentId);
    }
}

const MANAGED_LISTS: [keyof DesiredService, string][] = [
    ["ports", "appPorts"],
    ["domains", "domains"],
    ["exposures", "publicPorts"],
    ["volumes", "appVolumes"],
    ["cronJobs", "cronJobs"],
];

/** A generated domain the file names under `domains` stays even with `public: false`. */
function listed(service: DesiredService, hostname: string) {
    return !!service.domains?.some((appDomain) => appDomain.hostname === hostname);
}

function lacking(wanted: EnvVariables, stored: EnvVariables, managedFields: string): EnvVariables {
    const managed = new Set(JSON.parse(managedFields) as string[]);
    return Object.fromEntries(
        Object.entries(wanted).filter(([name, value]) => !managed.has(`env.${name}`) && stored[name] !== value),
    );
}

type NamedConnection = { id: string; name: string };

function backupStorage(
    connections: NamedConnection[],
    existing: { storageConnectionId: string } | null,
    backup: Exclude<DesiredService["backup"], false | undefined>,
    serviceName: string,
): NamedConnection {
    const wanted = backup.storage ?? (existing ? undefined : backup.defaultStorage);
    if (wanted) {
        const named = connections.find(({ name }) => name === wanted);
        if (!named) throw new ServiceException(`No Storage Connection is named ${wanted}.`);
        return named;
    }
    const kept = existing
        ? connections.find(({ id }) => id === existing.storageConnectionId)
        : connections.length === 1 && connections[0];
    if (!kept)
        throw new ServiceException(`Name the Storage Connection for ${serviceName}'s backups with backup.storage.`);
    return kept;
}

function managesBackups(backup: DesiredService["backup"]): boolean {
    if (backup === undefined) return false;
    return backup === false || !backup.byDefault;
}

/** As a dashboard change does. */
async function recordAccess(appId: string, existing?: CurrentService) {
    if (existing) await appService.recordAccessChanges(appId, existing.settings, { type: "SYSTEM" }, "fastploy.yaml");
}

const fileApplyService = new FileApplyService();
export default fileApplyService;
