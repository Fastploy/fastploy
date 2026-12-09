import * as z from "zod";
import { defineContract } from "@/shared/api/contract";

export const accountContracts = {
    whoami: defineContract({
        surface: "v1",
        method: "GET",
        path: "/whoami",
        summary: "The user, Organization and scope this key acts with",
        response: z.object({
            email: z.string(),
            organization: z.object({ id: z.string(), name: z.string() }),
            organizationRole: z.string(),
            key: z.object({ role: z.string(), projectIds: z.array(z.string()), environmentIds: z.array(z.string()) }),
        }),
        access: { kind: "signedIn" },
    }),
};
