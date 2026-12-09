import { bind } from "@/api/bind";
import variableRequestService from "@/server/apps/variable-request.service";
import stackService from "@/server/stacks/stack.service";
import {
    ensureKeyScope,
    ensureOrgAdmin,
    ensureWriteApp,
    type RequesterIdentity,
} from "@/server/utils/shared-authorization.utils";
import { variableRequestContracts } from "@/shared/contracts/v1/variable-request";
import type { VariableRequestCreateModel } from "@/shared/model/variable-request.model";

async function authorize(
    identity: RequesterIdentity,
    input: Pick<VariableRequestCreateModel, "appId" | "environmentId">,
) {
    const target = await variableRequestService.target(identity.session.organizationId, input);
    if (target.appId) await ensureWriteApp(identity, target.appId);
    else ensureOrgAdmin(identity);
    ensureKeyScope(identity, "DEPLOY", target);
    return target;
}

export const variableRequestRoutes = [
    bind(variableRequestContracts.createVariableRequest, async ({ body, identity }) => {
        const target = await authorize(identity, body);
        if (target.appId)
            await stackService.assertVariablesEditable(identity.session.organizationId, target.appId, body.names);
        return variableRequestService.create(identity.session.organizationId, identity.session.userId, body);
    }),
    bind(variableRequestContracts.getVariableRequest, async ({ identity, resolved: { variableRequest } }) => {
        return variableRequestService.status(identity.session.organizationId, variableRequest.id);
    }),
];
