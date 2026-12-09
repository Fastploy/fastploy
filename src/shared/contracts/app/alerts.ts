import type { AlertKind } from "@prisma/client";
import * as z from "zod";
import { defineContract } from "@/shared/api/contract";
import { keys } from "@/shared/api/keys";
import { alertKindLabels } from "@/shared/model/alert.model";
import { overviewContracts } from "./overview";

const alertKind = z.enum(Object.keys(alertKindLabels) as [AlertKind, ...AlertKind[]]);

const alertRow = z.object({
    id: z.string(),
    kind: alertKind,
    subjectName: z.string(),
    /** Relative to the dashboard. */
    path: z.string(),
    detail: z.string(),
    appId: z.string().nullable(),
    openedAt: z.date(),
    resolvedAt: z.date().nullable(),
    read: z.boolean(),
});

export type AlertRow = z.infer<typeof alertRow>;

const listAlertsContract = defineContract({
    surface: "app",
    method: "GET",
    path: "/alerts",
    summary:
        "The Alerts the signed-in person sees, open and resolved in the last seven days, newest first: an App's to whoever may read the App, a Backup's to whoever has access to Backups, the rest to owners and admins",
    // Bounded: at most one open Alert per subject and kind, resolved ones for seven days, 200 at most.
    response: z.array(alertRow),
    access: { kind: "signedIn" },
});

export const alertsContracts = {
    listAlerts: listAlertsContract,
    setAlertsRead: defineContract({
        surface: "app",
        method: "POST",
        path: "/alerts/read",
        summary: "Mark Alerts the signed-in person sees read or unread for them; others are ignored",
        body: z.object({ alertIds: z.array(z.string().min(1)).min(1).max(200), read: z.boolean() }),
        response: z.object({ count: z.number().int().min(0) }),
        access: { kind: "signedIn" },
        // `/alerts` starts the list's key and the sidebar's count; the Overview shows Needs attention.
        invalidates: () => [keys.prefix(listAlertsContract), keys.prefix(overviewContracts.getOverview)],
    }),
};
