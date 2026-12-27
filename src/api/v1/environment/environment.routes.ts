import { authorize } from "@/api/authorize";
import { bind } from "@/api/bind";
import dataAccess from "@/server/adapters/db.client";
import appTemplateService from "@/server/apps/app-template.service";
import { checkDatabaseSize } from "@/server/apps/app-template.utils";
import backupPolicyService from "@/server/backups/backup-policy.service";
import zeeliVaultInstallationService from "@/server/connections/zeeli-vault-installation.service";
import environmentService from "@/server/projects/environment.service";
import projectService from "@/server/projects/project.service";
import type { RequesterIdentity } from "@/server/utils/shared-authorization.utils";
import {
    ensureCreateAppInProject,
    ensureKeyScope,
    ensureOrgAdmin,
    keyReaches,
} from "@/server/utils/shared-authorization.utils";
import { environmentContracts } from "@/shared/contracts/v1/environment";
import type { DatabaseSize } from "@/shared/model/database-size.model";
import { type DatabaseEngine, databaseEngines, engineTemplate } from "@/shared/model/fastploy-file.model";
import { ApiNotFoundException } from "@/shared/model/service.exception.model";
import { databaseVersionOfApp } from "@/shared/templates/database-versions";

async function requireEnvironment(identity: RequesterIdentity, environmentId: string) {
    const environment = await environmentService.getByIdForOrganization(identity.session.organizationId, environmentId);
    if (!environment) throw new ApiNotFoundException();
    const subject = { projectId: environment.projectId, environmentId: environment.id };
    await authorize(
        identity,
        { kind: "resource", resource: "environment", param: "environmentId", level: "read" },
        subject,
    );
    return environment;
}

async function createDatabase(
    identity: RequesterIdentity,
    environmentId: string,
    body: { engine: DatabaseEngine; name?: string; version?: string; size?: Partial<DatabaseSize>; server?: string },
) {
    const environment = await requireEnvironment(identity, environmentId);
    await ensureCreateAppInProject(identity, environment.projectId);
    ensureKeyScope(identity, "FULL", { projectId: environment.projectId, environmentId: environment.id });
    const template = engineTemplate(body.engine);
    const appId = await appTemplateService.createDatabase(environment.projectId, environment.id, {
        appType: databaseEngines[body.engine].appType,
        name: body.name,
        version: body.version,
        size: body.size && template ? checkDatabaseSize(template, body.size) : body.size,
        serverName: body.server,
    });
    await backupPolicyService.backUpNewApps(identity.session.organizationId, [appId]);
    const app = await dataAccess.client.app.findUniqueOrThrow({
        where: { id: appId },
        select: { id: true, name: true, postgresMajor: true, containerImageSource: true },
    });
    const version = template && databaseVersionOfApp(template, app);
    return { appId: app.id, name: app.name, version: version ? { value: version.value, label: version.label } : null };
}

export const environmentRoutes = [
    bind(environmentContracts.listEnvironments, async ({ query, identity }) => {
        const project = await projectService.getByIdOrUndefined(identity.session.organizationId, query.projectId);
        if (!project) throw new ApiNotFoundException();
        await authorize(
            identity,
            { kind: "resource", resource: "project", param: "id", level: "read" },
            { projectId: project.id },
        );
        const environments = await environmentService.getAllForProject(
            identity.session.organizationId,
            query.projectId,
        );
        return environments
            .filter((environment) => !environment.deletionRequestedAt && keyReaches(identity, environment))
            .map(({ compute: _compute, ...environment }) => environment);
    }),
    bind(environmentContracts.createEnvironment, async ({ body: { projectId, ...input }, identity }) => {
        ensureOrgAdmin(identity);
        ensureKeyScope(identity, "FULL", { projectId });
        return environmentService.create(identity.session.organizationId, projectId, input);
    }),
    bind(environmentContracts.listEnvironmentVariables, async ({ resolved: { environment } }) => {
        return {
            names: await environmentService.getSharedVariableNames(environment.organizationId, environment.id),
        };
    }),
    bind(environmentContracts.setEnvironmentVariables, async ({ params, body, identity }) => {
        const environment = await requireEnvironment(identity, params.environmentId);
        ensureOrgAdmin(identity);
        ensureKeyScope(identity, "DEPLOY", { projectId: environment.projectId, environmentId: environment.id });
        return {
            names: await environmentService.setSharedValues(environment.organizationId, environment.id, body.variables),
        };
    }),
    bind(environmentContracts.createDatabase, ({ identity, params, body }) =>
        createDatabase(identity, params.environmentId, body),
    ),
    bind(environmentContracts.linkZeeliVault, async ({ params, body, identity }) => {
        ensureOrgAdmin(identity);
        const environment = await requireEnvironment(identity, params.environmentId);
        ensureKeyScope(identity, "FULL", { projectId: environment.projectId, environmentId: environment.id });
        return zeeliVaultInstallationService.linkEnvironment(identity.session, environment.id, body);
    }),
];
