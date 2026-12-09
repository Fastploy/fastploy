import dataAccess from "@/server/adapters/db.client";
import appLogsService from "@/server/apps/app-logs.service";
import registryService from "@/server/builds/registry.service";
import computeEntityService from "@/server/compute/compute.service";
import computeRegistryService from "@/server/compute/compute-registry.service";
import maintenanceTasksService from "@/server/platform/maintenance-tasks.service";
import paramService, { ParamService } from "@/server/platform/param.service";
import platformAuditService from "@/server/platform/platform-audit.service";
import type { OperatorConfirmation } from "@/server/platform/platform-step-up.service";
import type { PlatformSession } from "@/shared/model/platform-session.model";
import { isPlatformWideTask, type PlatformTask } from "@/shared/model/platform-task.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import { SizeConverter } from "@/shared/utils/size-converter.utils";

type Change = { action: PlatformTask | "setOpenApiSpecEnabled"; organizationId?: string; reason: string };

/** Undefined for a platform-wide change. */
async function organizationOf(organizationId: string | undefined) {
    if (organizationId === undefined) return undefined;
    const organization = await dataAccess.client.organization.findUnique({
        where: { id: organizationId },
        select: { id: true },
    });
    if (!organization) throw new ServiceException("Organization not found.");
    return organizationId;
}

/** The Organization is checked before the confirmation is spent, so a refused change costs no code. */
async function run(
    session: PlatformSession,
    confirmation: OperatorConfirmation,
    change: Change,
    operation: () => Promise<string>,
) {
    const organizationId = await organizationOf(change.organizationId);
    await confirmation.spend();
    const audit = {
        actor: session,
        action: `platform.settings.${change.action}`,
        targetType: "PLATFORM_SETTINGS",
        organizationId,
        reason: change.reason,
        ...confirmation.request,
    };
    await platformAuditService.record({ ...audit, action: `${audit.action}.requested` });
    try {
        const message = await operation();
        await platformAuditService.record(audit);
        return message;
    } catch (error) {
        await platformAuditService.record({
            ...audit,
            outcome: "FAILURE",
            metadata: { error: "Platform settings operation failed." },
        });
        throw error;
    }
}

/** Each Compute's registry Server makes the registry's container anew. */
async function restartRegistries(organizationId: string) {
    const computes = await computeEntityService.getAllForOrganization(organizationId);
    await Promise.all(computes.map((compute) => computeRegistryService.redeploy(compute.id)));
    return "Image storage restarting";
}

/** "Purge registry images": every image's tags go now, and each registry collects their layers (`registry.gc`). */
async function purgeImages(organizationId: string) {
    const computes = await computeEntityService.getAllForOrganization(organizationId);
    const deleted = await Promise.all(computes.map((compute) => registryService.purgeRegistryImages(compute.id)));
    const size = deleted.reduce((sum, bytes) => sum + bytes, 0);
    return `${SizeConverter.convertBytesToReadableSize(size)} of images deleted`;
}

const TASKS: Record<PlatformTask, (organizationId: string) => Promise<string>> = {
    cleanupOldTmpFiles: async () => {
        await maintenanceTasksService.deleteTempFiles();
        return "Temporary files cleaned";
    },
    deleteOldAppLogs: async () => {
        await appLogsService.deleteOldAppLogs();
        return "Old App logs deleted";
    },
    updateRegistry: restartRegistries,
    purgeRegistryImages: purgeImages,
};

class PlatformSettingsTaskService {
    async runTask(
        session: PlatformSession,
        confirmation: OperatorConfirmation,
        task: PlatformTask,
        { organizationId, reason }: { organizationId?: string; reason: string },
    ) {
        const platformWide = isPlatformWideTask(task);
        if (!platformWide && !organizationId) throw new ServiceException("Choose an Organization.");
        const target = platformWide ? undefined : organizationId;
        return run(session, confirmation, { action: task, organizationId: target, reason }, () =>
            TASKS[task](target ?? ""),
        );
    }

    setOpenApiSpecEnabled(
        session: PlatformSession,
        confirmation: OperatorConfirmation,
        enabled: boolean,
        reason: string,
    ) {
        return run(session, confirmation, { action: "setOpenApiSpecEnabled", reason }, async () => {
            await paramService.save({
                name: ParamService.API_OPEN_API_SPEC_ENABLED,
                value: enabled ? "true" : "false",
            });
            return `OpenAPI routes ${enabled ? "on" : "off"}`;
        });
    }
}

const platformSettingsTaskService = new PlatformSettingsTaskService();
export default platformSettingsTaskService;
