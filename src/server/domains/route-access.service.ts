import { ForbiddenException, ServiceException } from "@/shared/model/service.exception.model";
import type { UserSession } from "@/shared/model/sim-session.model";
import { UserGroupUtils } from "@/shared/utils/role.utils";
import dataAccess from "../adapters/db.client";
import userSessionService from "../auth/user-session.service";
import { withRouteAccessToken } from "./route-access.utils";

/**
 * People who may read the App in its Organization get a one-time hand-off to the protected hostname, where a verify
 * swaps it for a cookie.
 */
class RouteAccessService {
    /**
     * Only an https address on a hostname the App routes is a place to go back to, so team login never redirects
     * anywhere else.
     */
    async signIn(session: UserSession, appId: string, returnTo: string): Promise<string> {
        const target = URL.canParse(returnTo) ? new URL(returnTo) : undefined;
        if (target?.protocol !== "https:") throw new ServiceException("This link is not a protected domain.");
        const app = await dataAccess.client.app.findFirst({
            where: {
                id: appId,
                protection: "TEAM",
                domains: { some: { hostname: target.hostname, unverifiedIn: "" } },
            },
            select: { id: true, name: true, project: { select: { organizationId: true } } },
        });
        if (!app) throw new ServiceException("This domain does not use team login.");
        const member = await userSessionService.inOrganization(session, app.project.organizationId);
        if (!member || !UserGroupUtils.sessionHasReadAccessForApp(member, app.id))
            throw new ForbiddenException(`Only people who can see ${app.name} in Fastploy can open it.`);
        return withRouteAccessToken(target, { app: app.id, host: target.hostname, user: session.userId });
    }
}

const routeAccessService = new RouteAccessService();
export default routeAccessService;
