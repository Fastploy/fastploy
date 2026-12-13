import * as z from "zod";

/** App IDs are readable slugs (app-web-170e0559); others are UUIDs, cuids or Better Auth IDs (mixed case). */
const resourceId = z.string().regex(/^[A-Za-z0-9_-]{1,100}$/);

export const LIVE_TOPICS = [
    "app",
    "build",
    "run",
    "stack",
    "compute",
    "backup",
    "domain",
    "alert",
    "organization",
] as const;
export type LiveTopic = (typeof LIVE_TOPICS)[number];

/** It names no object, only the kind of thing that changed. */
const ORGANIZATION_CHANGE_KINDS = ["projects", "apps", "members", "settings", "computes", "connections"] as const;

const optional = { projectId: resourceId.optional(), environmentId: resourceId.optional() };

/** Builds and runs belong to an App, so they carry `appId`; the Organization-wide topics carry `organizationId`. */
export const liveChangeSchema = z.discriminatedUnion("topic", [
    z.object({ topic: z.literal("app"), id: resourceId, ...optional }),
    z.object({ topic: z.literal("build"), id: resourceId, appId: resourceId }),
    z.object({ topic: z.literal("run"), id: resourceId, appId: resourceId }),
    z.object({ topic: z.literal("stack"), id: resourceId, ...optional }),
    z.object({ topic: z.literal("compute"), id: resourceId }),
    z.object({ topic: z.literal("backup"), id: resourceId, organizationId: resourceId, appId: resourceId.optional() }),
    z.object({ topic: z.literal("domain"), id: resourceId, organizationId: resourceId }),
    z.object({
        topic: z.literal("alert"),
        id: resourceId,
        organizationId: resourceId,
        appId: resourceId.optional(),
        /** `backup` for a backup's Alert, which those with backup access see. */
        kind: z.literal("backup").optional(),
    }),
    z.object({ topic: z.literal("organization"), id: resourceId, kind: z.enum(ORGANIZATION_CHANGE_KINDS) }),
]);
export type LiveChange = z.infer<typeof liveChangeSchema>;

/**
 * The server checks the audience of Organization rooms: `backups` (backup access), `domains` and `admins` (admins),
 * `organization` (any member).
 */
export const liveSubscriptionSchema = z.discriminatedUnion("topic", [
    z.object({ topic: z.enum(["app", "stack", "compute"]), id: resourceId }),
    z.object({ topic: z.enum(["backups", "domains", "admins", "organization"]) }),
]);
export type LiveSubscription = z.infer<typeof liveSubscriptionSchema>;

/**
 * `joined`: every change sent from then on reaches the page; `refused`: asking again does not change it; `failed`: a
 * later attempt may work.
 */
export type LiveSubscribeAnswer = "joined" | "refused" | "failed";

export function liveRoomName(subscription: LiveSubscription, organizationId: string) {
    return "id" in subscription
        ? `${subscription.topic}:${subscription.id}`
        : `${subscription.topic}:${organizationId}`;
}

/**
 * So only those who may see it hear of it. An App's Alert also reaches owners and admins, who see every Alert, so the
 * sidebar's count and the Alerts page follow it without that App open.
 */
export function liveRoomsOf(change: LiveChange): string[] {
    switch (change.topic) {
        case "app":
        case "stack":
        case "compute":
            return [`${change.topic}:${change.id}`];
        case "build":
        case "run":
            return [`app:${change.appId}`];
        case "backup":
            // An App's page shows its schedules' latest Backup to whoever reads the App.
            return change.appId
                ? [`backups:${change.organizationId}`, `app:${change.appId}`]
                : [`backups:${change.organizationId}`];
        case "domain":
            return [`domains:${change.organizationId}`];
        case "alert":
            if (change.appId) return [`app:${change.appId}`, `admins:${change.organizationId}`];
            return [change.kind === "backup" ? `backups:${change.organizationId}` : `admins:${change.organizationId}`];
        case "organization":
            return [`organization:${change.id}`];
        default:
            return change satisfies never;
    }
}

/**
 * For when changes were lost, such as while the API's listening connection to PostgreSQL was down. Nothing for a room
 * this model does not name.
 */
export function refreshOfRoom(room: string): LiveChange[] {
    const [kind, id] = room.split(":");
    const reread = "reconnected";
    const changes: Record<string, (id: string) => unknown[]> = {
        app: (appId) => [{ topic: "app", id: appId }],
        stack: (stackId) => [{ topic: "stack", id: stackId }],
        compute: (computeId) => [{ topic: "compute", id: computeId }],
        backups: (organizationId) => [{ topic: "backup", id: reread, organizationId }],
        domains: (organizationId) => [{ topic: "domain", id: reread, organizationId }],
        admins: (organizationId) => [{ topic: "alert", id: reread, organizationId }],
        organization: (organizationId) => [
            { topic: "organization", id: organizationId, kind: "projects" },
            { topic: "organization", id: organizationId, kind: "members" },
        ],
    };
    const build = kind && id ? changes[kind] : undefined;
    return (build?.(id ?? "") ?? []).flatMap((change) => {
        const parsed = liveChangeSchema.safeParse(change);
        return parsed.success ? [parsed.data] : [];
    });
}
