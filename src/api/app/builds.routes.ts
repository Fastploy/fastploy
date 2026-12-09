import { bind } from "@/api/bind";
import buildService from "@/server/builds/build.service";
import deploymentCancelService from "@/server/deployments/deployment-cancel.service";
import { actorName } from "@/server/deployments/deployment-origin.utils";
import { buildsContracts } from "@/shared/contracts/app/builds";
import { CatchUtils } from "@/shared/utils/catch.utils";
import { UserGroupUtils } from "@/shared/utils/role.utils";

export const buildsRoutes = [
    bind(buildsContracts.listBuilds, async ({ identity: { session } }) => {
        const builds = await CatchUtils.resultOrUndefined(() => buildService.getAllBuilds(session.organizationId));
        return {
            builds: (builds ?? []).filter((build) => UserGroupUtils.sessionHasReadAccessForApp(session, build.appId)),
            available: builds !== undefined,
        };
    }),
    bind(buildsContracts.stopBuild, async ({ identity: { session }, params, resolved: { row } }) => {
        await deploymentCancelService.cancelBuild(row.appId, params.buildId, await actorName(session));
        return undefined;
    }),
];
