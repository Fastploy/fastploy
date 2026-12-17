import * as z from "zod";
import { defineContract } from "@/shared/api/contract";
import { keys } from "@/shared/api/keys";
import { organizationNameZodModel } from "@/shared/model/account.model";
import { meContracts } from "./me";

const paletteApp = z.object({
    id: z.string(),
    name: z.string(),
    projectId: z.string(),
    projectName: z.string(),
    environmentId: z.string(),
    environmentName: z.string(),
    sourceType: z.string(),
    /** Without one it cannot deploy. */
    sourceConfigured: z.boolean(),
    deleting: z.boolean(),
});

const paletteStack = z.object({
    id: z.string(),
    name: z.string(),
    projectId: z.string(),
    projectName: z.string(),
    environmentId: z.string(),
    environmentName: z.string(),
    /** An imported Compose Stack has no page: it opens on the canvas. */
    imported: z.boolean(),
    /** The Compose file or fastploy.yaml it follows. */
    path: z.string().nullable(),
});

const paletteAppRef = z.object({
    appId: z.string(),
    appName: z.string(),
    projectId: z.string(),
    environmentId: z.string(),
});

export const shellContracts = {
    searchPalette: defineContract({
        surface: "app",
        method: "GET",
        path: "/palette",
        summary:
            "What the command palette offers: without a search the Projects, Apps and Stacks the person may open, with one the App domains, commits and Domains that match",
        query: z.object({ q: z.string().trim().max(200).optional() }),
        response: z.object({
            projects: z.array(z.object({ id: z.string(), name: z.string() })),
            apps: z.array(paletteApp),
            stacks: z.array(paletteStack),
            appDomains: z.array(paletteAppRef.extend({ hostname: z.string() })),
            /** Each with the newest Deployment of it, which the palette opens. */
            commits: z.array(
                paletteAppRef.extend({ sha: z.string(), message: z.string().nullable(), deploymentId: z.string() }),
            ),
            domains: z.array(z.object({ id: z.string(), name: z.string() })),
        }),
        access: { kind: "signedIn" },
    }),
    saveOrganizationName: defineContract({
        surface: "app",
        method: "POST",
        path: "/organization/name",
        summary: "Rename the active Organization",
        body: organizationNameZodModel,
        response: z.object({ name: z.string() }),
        access: { kind: "organization", role: "admin" },
        // The sidebar, the switcher and General read the name from /me.
        invalidates: () => [keys.prefix(meContracts.getMe)],
    }),
};
