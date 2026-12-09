import { authorize } from "@/api/authorize";
import { resolvers } from "@/api/resolvers";
import type { RequesterIdentity } from "@/server/utils/shared-authorization.utils";
import { ApiNotFoundException } from "@/shared/model/service.exception.model";

/** For what authorizes itself outside the pipeline: the database tunnel's WebSocket, and Backups. */
export async function requireApiAppAccess(
    identity: RequesterIdentity,
    appId: string,
    level: "read" | "deploy" | "write",
) {
    const { organizationId, userId } = identity.session;
    const found = await resolvers.app.load({ organizationId, userId, identity, id: appId, params: { appId } });
    if (!found) throw new ApiNotFoundException();
    await authorize(identity, { kind: "resource", resource: "app", param: "appId", level }, found.subject);
    return found.rows.app;
}
