import { bind } from "@/api/bind";
import { requireApiAppAccess } from "@/api/v1/app/app-access";
import appService from "@/server/apps/app.service";
import { AppTemplateUtils } from "@/server/apps/app-template.utils";
import type { RequesterIdentity } from "@/server/utils/shared-authorization.utils";
import { tunnelContracts } from "@/shared/contracts/v1/app-tunnel";
import { ServiceException } from "@/shared/model/service.exception.model";

/** Reaching a database's data needs what deploying it needs. */
export async function tunnelDatabase(identity: RequesterIdentity, appId: string) {
    const { id } = await requireApiAppAccess(identity, appId, "deploy");
    const app = await appService.getExtendedForExecution(id);
    if (app.appType === "APP") throw new ServiceException(`${app.name} is not a database.`);
    return { app, database: AppTemplateUtils.getDatabaseModelFromApp(app, "127.0.0.1") };
}

export const tunnelRoutes = [
    bind(tunnelContracts.getTunnelConnection, async ({ params, identity }) => {
        const { app, database } = await tunnelDatabase(identity, params.appId);
        return {
            appType: app.appType,
            url: database.internalConnectionUrl,
            username: database.username,
            password: database.password,
            database: database.databaseName,
        };
    }),
];
