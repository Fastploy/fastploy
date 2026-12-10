import { bind } from "@/api/bind";
import dataAccess from "@/server/adapters/db.client";
import appService from "@/server/apps/app.service";
import { accessChanges } from "@/server/apps/app-access.utils";
import appDeletionService from "@/server/apps/app-deletion.service";
import appLogsService from "@/server/apps/app-logs.service";
import { appForViewer } from "@/server/apps/app-view.utils";
import backupPolicyService from "@/server/backups/backup-policy.service";
import appMetricsReportService from "@/server/metrics/app-metrics-report.service";
import {
    ensureCreateAppInProject,
    ensureKeyScope,
    ensureOrgAdmin,
    ensureWriteApp,
    keyReaches,
} from "@/server/utils/shared-authorization.utils";
import { appContracts } from "@/shared/contracts/v1/app";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import { ApiNotFoundException, ServiceException } from "@/shared/model/service.exception.model";
import { required } from "@/shared/utils/required.utils";
import { UserGroupUtils } from "@/shared/utils/role.utils";

export const appRoutes = [
    bind(appContracts.listApps, async ({ query, identity }) => {
        const apps = query.projectId
            ? await appService.getAllAppsByProjectIdForOrganization(identity.session.organizationId, query.projectId)
            : await appService.getAllForOrganization(identity.session.organizationId);
        const reachable = apps.filter((app) => keyReaches(identity, app));
        if (UserGroupUtils.isAdmin(identity.session)) return reachable;
        return reachable
            .filter((app) => UserGroupUtils.sessionHasReadAccessForApp(identity.session, app.id))
            .map((app) => appForViewer(identity.session, app));
    }),
    bind(appContracts.getApp, async ({ identity, resolved }) => {
        const { app } = resolved;
        return appForViewer(identity.session, await appService.getExtendedById(app.id));
    }),
    bind(appContracts.getAppLogs, async ({ query, resolved }) => {
        const { app } = resolved;
        const logs = await appLogsService.getCurrentLogs(app.id, query.lines, query.since, query.after);
        return { appId: app.id, lines: query.lines, logs };
    }),
    bind(appContracts.getAppMetrics, async ({ query, resolved }) => {
        const { app } = resolved;
        return appMetricsReportService.report(app.id, query.range, query.deploymentId);
    }),
    bind(appContracts.saveApp, async ({ body, identity }) => {
        let existing: AppExtendedModel | null = null;
        if (!body.id) {
            const project = await dataAccess.client.project.findFirst({
                where: { id: body.projectId, organizationId: identity.session.organizationId },
            });
            if (!project) throw new ApiNotFoundException();
            await ensureCreateAppInProject(identity, body.projectId);
            ensureKeyScope(identity, "FULL", body);
        } else {
            existing = await appService
                .getExtendedByIdForOrganization(identity.session.organizationId, body.id)
                .catch(() => null);
            if (!existing) throw new ApiNotFoundException();
            await ensureWriteApp(identity, required(existing.id));
            ensureKeyScope(identity, "FULL", existing);
            if (body.projectId !== existing.projectId) {
                throw new ServiceException("projectId cannot be changed for an existing app.");
            }
        }
        if (body.securityContextPrivileged) {
            ensureOrgAdmin(identity);
        }
        const saved = await appService.saveAppExtendedModel({ ...existing, ...body });
        await backupPolicyService.backUpNewApps(identity.session.organizationId, [saved.id]);
        // Applied at once, as in the dashboard, rather than at the next Route check.
        if (existing && accessChanges(saved.name, existing, saved).length) {
            const { userId, email } = identity.session;
            await appService.recordAccessChanges(saved.id, existing, { type: "API_KEY", userId, email });
            await appService.applyAccess(saved.id);
        }
        return saved;
    }),
    bind(appContracts.deleteApp, async ({ query, resolved: { app } }) => {
        await appDeletionService.deleteById(app.id, { withoutLastBackup: query.withoutLastBackup });
        return undefined;
    }),
];
