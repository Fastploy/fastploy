import * as z from "zod";
import { defineContract } from "@/shared/api/contract";
import { stagedChangeZodModel } from "@/shared/model/staged-change.model";

const params = z.object({ appId: z.string() });
const response = z.object({ changes: stagedChangeZodModel.array() });

/** The same view and write for agents and people. */
export const appChangeContracts = {
    listAppChanges: defineContract({
        surface: "v1",
        method: "GET",
        path: "/apps/:appId/changes",
        summary:
            "List an App's saved changes its running Deployment does not have yet, old and new values with variables by name only; an App that never deployed lists none",
        params,
        response,
        access: { kind: "resource", resource: "app", param: "appId", level: "read" },
    }),
    discardAppChanges: defineContract({
        surface: "v1",
        method: "POST",
        path: "/apps/:appId/changes/discard",
        summary:
            "Put back what the App's running Deployment has for the changes named by key, or for every change that can be put back; returns what is still pending",
        params,
        body: z.object({ keys: z.array(z.string().min(1)).min(1).max(200).optional() }),
        response,
        access: { kind: "resource", resource: "app", param: "appId", level: "write" },
    }),
};
