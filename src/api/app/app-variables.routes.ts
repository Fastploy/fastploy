import { bind } from "@/api/bind";
import appService from "@/server/apps/app.service";
import appVariablesService from "@/server/apps/app-variables.service";
import zeeliVaultLinkService from "@/server/connections/zeeli-vault-link.service";
import { appVariablesContracts } from "@/shared/contracts/app/app-variables";
import { ServiceException } from "@/shared/model/service.exception.model";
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
    bind(appVariablesContracts.listAppZeeliVaultKeys, ({ identity: { session }, resolved: { app } }) =>
        zeeliVaultLinkService.keyNames(session.organizationId, app.environmentId),
    ),
    bind(appVariablesContracts.saveAppZeeliVaultSelection, ({ params, body }) =>
        appVariablesService.saveVaultSelection(params.appId, body),
    ),
];
