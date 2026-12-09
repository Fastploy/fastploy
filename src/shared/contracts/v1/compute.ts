import * as z from "zod";
import { defineContract } from "@/shared/api/contract";
import { securityActivityZodModel } from "@/shared/model/security-activity.model";

const computeSummaryZodModel = z.object({
    id: z.string(),
    name: z.string(),
    status: z.string(),
});

/** Like the Security tab, reading a Compute takes an Organization admin with a key not limited to some Projects. */
export const computeContracts = {
    listComputes: defineContract({
        surface: "v1",
        method: "GET",
        path: "/computes",
        summary: "The Organization's Computes, where Projects and Environments run",
        response: z.array(computeSummaryZodModel),
        access: { kind: "organization", role: "admin" },
    }),
    listSecurityActivity: defineContract({
        surface: "v1",
        method: "GET",
        path: "/computes/:computeId/security/activity",
        summary:
            "A Compute's Security activity history, newest first: lockdown and firewall changes, Server terminal sessions, SSH key removals and sign-ins. Pass the id of a page's last entry as before for the next page.",
        params: z.object({ computeId: z.string() }),
        query: z.object({
            before: z.string().min(1).optional(),
            limit: z.coerce.number().int().min(1).max(200).optional(),
        }),
        response: z.array(securityActivityZodModel),
        access: { kind: "resource", resource: "compute", param: "computeId", level: "read" },
    }),
};
