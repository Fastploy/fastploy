import * as z from "zod";
import { defineContract } from "@/shared/api/contract";
import { keys } from "@/shared/api/keys";
import { variableRequestStatusZodModel, variableRequestValuesZodModel } from "@/shared/model/variable-request.model";

const requestParams = z.object({ requestId: z.string() });

const getVariableRequest = defineContract({
    surface: "app",
    method: "GET",
    path: "/variable-requests/:requestId",
    summary:
        "A request for variable values: who asked, where they go, which are set, and whether this person may set them",
    params: requestParams,
    response: z.object({
        projectName: z.string(),
        /** Where the values go, such as "Variables of api in Shop / Production". */
        destination: z.string(),
        requestedBy: z.string().nullable(),
        note: z.string().nullable(),
        canWrite: z.boolean(),
        status: variableRequestStatusZodModel,
    }),
    access: { kind: "resource", resource: "variableRequest", param: "requestId", level: "read" },
});

export const variableRequestsContracts = {
    getVariableRequest,
    fulfillVariableRequest: defineContract({
        surface: "app",
        method: "POST",
        path: "/variable-requests/:requestId/fulfil",
        summary: "Store the values a person entered; they never go back to the requester",
        params: requestParams,
        body: variableRequestValuesZodModel,
        response: variableRequestStatusZodModel,
        access: { kind: "resource", resource: "variableRequest", param: "requestId", level: "write" },
        invalidates: ({ params }) => [keys.prefix(getVariableRequest, { requestId: params?.requestId })],
    }),
};
