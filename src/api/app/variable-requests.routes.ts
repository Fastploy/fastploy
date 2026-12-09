import { bind } from "@/api/bind";
import variableRequestService from "@/server/apps/variable-request.service";
import { variableRequestsContracts } from "@/shared/contracts/app/variable-requests";
import { UserGroupUtils } from "@/shared/utils/role.utils";

type Request = Awaited<ReturnType<typeof variableRequestService.get>>;

function destination(request: Request) {
    const place = `${request.environment.project.name} / ${request.environment.name}`;
    if (!request.app) return `Shared variables of ${place}`;
    return `${request.preview ? "Preview variables" : "Variables"} of ${request.app.name} in ${place}`;
}

export const variableRequestsRoutes = [
    bind(variableRequestsContracts.getVariableRequest, async ({ identity: { session }, params }) => {
        const request = await variableRequestService.get(session.organizationId, params.requestId);
        return {
            projectName: request.environment.project.name,
            destination: destination(request),
            requestedBy: request.requestedBy?.email ?? null,
            note: request.note,
            canWrite:
                UserGroupUtils.isAdmin(session) ||
                (!!request.appId && UserGroupUtils.sessionHasWriteAccessForApp(session, request.appId)),
            status: await variableRequestService.status(session.organizationId, request.id),
        };
    }),
    bind(variableRequestsContracts.fulfillVariableRequest, ({ identity: { session }, params, body }) =>
        variableRequestService.fulfill(session.organizationId, params.requestId, body.values),
    ),
];
