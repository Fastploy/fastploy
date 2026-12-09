import * as z from "zod";
import { defineContract } from "@/shared/api/contract";

const operatorLevel = z.enum(["reader", "manager", "owner"]);

/** Computed from the same rules the server authorizes with. */
export const permissionSummaryZodModel = z.object({
    can: z.object({
        manageOrganization: z.boolean(),
        manageTeam: z.boolean(),
        manageIntegrations: z.boolean(),
        manageCompute: z.boolean(),
        manageDomains: z.boolean(),
        accessBackups: z.boolean(),
        operator: operatorLevel.nullable(),
    }),
    projects: z.record(
        z.string(),
        z.object({ read: z.boolean(), createApps: z.boolean(), deleteApps: z.boolean(), writeApps: z.boolean() }),
    ),
    /** Every other App follows its Project. */
    apps: z.record(z.string(), z.enum(["read", "write"])),
});

export const meContracts = {
    getMe: defineContract({
        surface: "app",
        method: "GET",
        path: "/me",
        summary: "The signed-in person, their Organizations, and what they may do in the active one",
        response: z.object({
            user: z.object({ id: z.string(), email: z.string(), name: z.string(), twoFactorEnabled: z.boolean() }),
            /** None for someone with no ACTIVE membership, such as an operator. */
            organization: z.object({ id: z.string(), name: z.string(), role: z.string() }).nullable(),
            organizations: z.array(z.object({ id: z.string(), name: z.string() })),
            platformRole: z.string().nullable(),
            ...permissionSummaryZodModel.shape,
        }),
        access: { kind: "signedIn", withoutOrganization: true },
    }),
};
