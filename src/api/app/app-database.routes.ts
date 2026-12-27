import { bind } from "@/api/bind";
import appService from "@/server/apps/app.service";
import { AppTemplateUtils } from "@/server/apps/app-template.utils";
import connectionPoolerService from "@/server/apps/connection-pooler.service";
import { pooledConnectionUrls } from "@/server/apps/connection-pooler.utils";
import databaseUpgradeService from "@/server/apps/database-upgrade.service";
import postgresExtensionService from "@/server/apps/postgres-extension.service";
import publicDatabaseService from "@/server/apps/public-database.service";
import { signalCompute } from "@/server/compute/security-policy.service";
import { originOf } from "@/server/deployments/deployment-origin.utils";
import placementService from "@/server/runtime/placement.service";
import { appDatabaseContracts } from "@/shared/contracts/app/app-database";
import { servesOwnTls } from "@/shared/model/public-database.model";
import { ServiceException } from "@/shared/model/service.exception.model";

export const appDatabaseRoutes = [
    bind(appDatabaseContracts.getDatabaseCredentials, async ({ params }) => {
        const app = await appService.getExtendedForExecution(params.appId);
        const credentials = AppTemplateUtils.getDatabaseModelFromApp(app);
        const pooled = app.connectionPooling ? pooledConnectionUrls(app.id, credentials) : undefined;
        return { ...credentials, pooled, public: publicDatabaseService.connection(app) };
    }),
    bind(appDatabaseContracts.getDatabaseServer, ({ params }) => placementService.databaseServerOf(params.appId)),
    bind(appDatabaseContracts.chooseDatabaseServer, async ({ params, body }) => {
        await placementService.chooseDatabaseServer(params.appId, body.serverId);
        return undefined;
    }),
    bind(appDatabaseContracts.saveConnectionPooling, async ({ resolved: { app }, body }) => {
        if (app.appType !== "POSTGRES") throw new ServiceException("Only PostgreSQL databases have this setting.");
        if (body.connectionPooling)
            await connectionPoolerService.prepareDatabase(await appService.getExtendedForExecution(app.id));
        await appService.save({ id: app.id, ...body });
        await publicDatabaseService.apply(await appService.getExtendedForExecution(app.id));
        return undefined;
    }),
    bind(appDatabaseContracts.setPublicAccess, async ({ identity, params, body }) => {
        await publicDatabaseService.assertEditable(params.appId);
        // Applied even when the state was already recorded, so a retry finishes what a failed attempt left.
        const { appType, computeId } = await publicDatabaseService.setPublicState(params.appId, body.enabled);
        if (servesOwnTls(appType))
            await appService.requestDeploy(
                params.appId,
                false,
                undefined,
                undefined,
                await originOf(identity, "settings"),
            );
        else await publicDatabaseService.apply(await appService.getExtendedForExecution(params.appId));
        await signalCompute(computeId);
        return undefined;
    }),
    bind(appDatabaseContracts.listPostgresExtensions, ({ params }) => postgresExtensionService.list(params.appId)),
    bind(appDatabaseContracts.installPostgresExtension, async ({ params, body }) => {
        await postgresExtensionService.install(params.appId, body.name);
        return undefined;
    }),
    bind(appDatabaseContracts.getDatabaseUpgrade, ({ params }) => databaseUpgradeService.status(params.appId)),
    bind(appDatabaseContracts.upgradeDatabase, async ({ identity, params, body }) => {
        const { triggeredBy } = await originOf(identity, "settings");
        await databaseUpgradeService.start(params.appId, body.version, triggeredBy);
        return undefined;
    }),
    bind(appDatabaseContracts.undoDatabaseUpgrade, async ({ identity, params }) => {
        const { triggeredBy } = await originOf(identity, "settings");
        await databaseUpgradeService.undo(params.appId, triggeredBy);
        return undefined;
    }),
    bind(appDatabaseContracts.removePostgresExtension, async ({ params, query }) => {
        await postgresExtensionService.remove(params.appId, query.name);
        return undefined;
    }),
];
