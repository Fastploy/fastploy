import { bind } from "@/api/bind";
import appService from "@/server/apps/app.service";
import appVariablesService from "@/server/apps/app-variables.service";
import gitService from "@/server/builds/git.service";
import zeeliVaultLinkService from "@/server/connections/zeeli-vault-link.service";
import serviceVariablesService from "@/server/deployments/service-variables.service";
import environmentService from "@/server/projects/environment.service";
import { appVariablesContracts } from "@/shared/contracts/app/app-variables";
import { ServiceException } from "@/shared/model/service.exception.model";
import { isConfiguredSource, isGitSource } from "@/shared/utils/git-source.utils";
import { UserGroupUtils } from "@/shared/utils/role.utils";

export const appVariablesRoutes = [
    // Its reference resolves nowhere but the App's own Environment.
    bind(appVariablesContracts.connectAppToDatabase, async ({ identity: { session }, resolved: { app }, body }) => {
        const database = await appService.getByIdOrUndefined(body.databaseAppId);
        if (
            !database ||
            database.appType === "APP" ||
            database.environmentId !== app.environmentId ||
            !UserGroupUtils.sessionHasReadAccessForApp(session, database.id)
        )
            throw new ServiceException("Choose a database of this App's Environment.");
        return { variable: await appVariablesService.connectToDatabase(app.id, database) };
    }),
    bind(appVariablesContracts.saveAppVariables, ({ params, body }) => appVariablesService.save(params.appId, body)),
    bind(appVariablesContracts.saveAppBuildVariableNames, async ({ params, body }) => ({
        buildVariableNames: await appVariablesService.saveBuildVariableNames(params.appId, body.buildVariableNames),
    })),
    bind(appVariablesContracts.readAppEnvFiles, async ({ resolved: { app } }) => {
        if (!isGitSource(app.sourceType))
            throw new ServiceException("Only an App built from a repository has .env files.");
        if (!isConfiguredSource(app)) throw new ServiceException("Choose the App's repository and branch first.");
        return gitService.readEnvFiles(await appService.getExtendedForExecution(app.id), app.rootDirectory);
    }),
    // Only the Apps the person may read, as everywhere else.
    bind(appVariablesContracts.listAppReferenceVariables, async ({ identity: { session }, resolved: { app } }) => {
        const [shared, services] = await Promise.all([
            environmentService.getSharedVariableNames(session.organizationId, app.environmentId),
            serviceVariablesService.referenceNames(app.environmentId, app.id),
        ]);
        return {
            shared,
            services: services
                .filter(({ appId }) => UserGroupUtils.sessionHasReadAccessForApp(session, appId))
                .map(({ service, appName, names }) => ({ service, appName, names })),
        };
    }),
    bind(appVariablesContracts.listAppZeeliVaultKeys, ({ identity: { session }, resolved: { app } }) =>
        zeeliVaultLinkService.keyNames(session.organizationId, app.environmentId),
    ),
    bind(appVariablesContracts.saveAppZeeliVaultSelection, ({ params, body }) =>
        appVariablesService.saveVaultSelection(params.appId, body),
    ),
];
