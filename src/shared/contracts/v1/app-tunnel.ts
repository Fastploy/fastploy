import * as z from "zod";
import { defineContract } from "@/shared/api/contract";

export const tunnelContracts = {
    getTunnelConnection: defineContract({
        surface: "v1",
        method: "GET",
        path: "/apps/:appId/tunnel/connection",
        summary:
            "A database's connection settings, for the command fastploy db connect runs through its tunnel. The CLI hands them to that command and never prints them.",
        params: z.object({ appId: z.string() }),
        response: z.object({
            appType: z.string(),
            /** For 127.0.0.1 and the database's own port; the CLI puts its tunnel's port in. */
            url: z.string(),
            username: z.string(),
            password: z.string(),
            database: z.string(),
        }),
        // Reaching a database's data needs what deploying it needs, as in the dashboard's Connect tab.
        access: { kind: "resource", resource: "app", param: "appId", level: "deploy" },
        // It answers the database's password, so it reads the key's group fresh.
        cache: false,
    }),
};
