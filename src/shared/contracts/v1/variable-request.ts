import * as z from "zod";
import { defineContract, POLLED_RATE_LIMIT } from "@/shared/api/contract";
import { variableRequestCreateZodModel, variableRequestStatusZodModel } from "@/shared/model/variable-request.model";

export const variableRequestContracts = {
    createVariableRequest: defineContract({
        surface: "v1",
        method: "POST",
        path: "/variable-requests",
        summary: "Ask a person to set variable values through a link, without the requester seeing them",
        body: variableRequestCreateZodModel,
        response: variableRequestStatusZodModel,
        access: {
            kind: "inHandler",
            reason: "The App or Environment the body names decides: whoever may set these variables may ask for them.",
        },
    }),
    getVariableRequest: defineContract({
        surface: "v1",
        method: "GET",
        path: "/variable-requests/:id",
        summary: "Which requested variables have a value, and whether the request is complete",
        params: z.object({ id: z.string() }),
        response: variableRequestStatusZodModel,
        access: { kind: "resource", resource: "variableRequest", param: "id", level: "read" },
        rateLimit: POLLED_RATE_LIMIT,
    }),
};
