import { LIVE_TOPICS, liveChangeSchema, liveRoomsOf, liveSubscriptionSchema, refreshOfRoom } from "../live";
import { invalidatedBy } from "./index";

const appId = "app-web-170e0559";
const id = "0f5c1f2e-8f3b-4f0e-9d7a-2b1c3d4e5f60";

describe("live invalidation", () => {
    it("maps a change of every topic to the query key prefixes it makes stale", () => {
        const cases = {
            app: [
                { topic: "app", id: appId, projectId: "p-1" },
                [
                    ["app", "apps", appId],
                    ["app", "projects", "p-1", "canvas"],
                ],
            ],
            build: [
                { topic: "build", id: "b-1", appId },
                [
                    ["app", "apps", appId, "builds"],
                    ["app", "builds"],
                ],
            ],
            run: [
                { topic: "run", id: "run-1", appId },
                [
                    ["app", "apps", appId, "cron-jobs"],
                    ["app", "runs", "run-1"],
                ],
            ],
            stack: [
                { topic: "stack", id, projectId: "p-1" },
                [
                    ["app", "stacks", id],
                    ["app", "projects", "p-1", "canvas"],
                ],
            ],
            compute: [
                { topic: "compute", id },
                [
                    ["app", "computes", id],
                    ["app", "computes"],
                ],
            ],
            backup: [
                { topic: "backup", id: "run-1", appId, organizationId: "org-1" },
                [
                    ["app", "backups"],
                    ["app", "apps", appId],
                ],
            ],
            domain: [{ topic: "domain", id: "d-1", organizationId: "org-1" }, [["app", "domains"]]],
            alert: [{ topic: "alert", id: "a-1", organizationId: "org-1" }, [["app", "alerts"]]],
            organization: [
                { topic: "organization", id: "org-1", kind: "members" },
                [
                    ["app", "team"],
                    ["app", "me"],
                    ["app", "overview"],
                ],
            ],
        } as const;
        // Every topic is in the table; a new topic fails here until it says what it invalidates.
        expect(Object.keys(cases).sort()).toEqual([...LIVE_TOPICS].sort());
        for (const [change, prefixes] of Object.values(cases))
            expect(invalidatedBy(liveChangeSchema.parse(change))).toEqual(prefixes);
    });

    it("tells an Organization change by its kind, never by the objects it names", () => {
        const of = (kind: string) =>
            invalidatedBy(liveChangeSchema.parse({ topic: "organization", id: "org-1", kind }));
        expect(of("projects")).toEqual([
            ["app", "projects"],
            ["app", "me"],
            ["app", "overview"],
        ]);
        // A new App or database shows on the Overview, and a new Compute in Monitoring's picker too.
        expect(of("apps")).toEqual([
            ["app", "projects"],
            ["app", "overview"],
        ]);
        expect(of("computes")).toEqual([
            ["app", "computes"],
            ["app", "overview"],
            ["app", "monitoring"],
        ]);
        expect(of("settings")).toEqual([["app", "me"]]);
        expect(liveChangeSchema.safeParse({ topic: "organization", id: "org-1", kind: "secrets" }).success).toBe(false);
    });

    it("sends each change to its rooms: the App's, the resource's, or the Organization's for its audience, and an App's Alert to the admins too", () => {
        const room = (change: object) => liveRoomsOf(liveChangeSchema.parse(change)).join(" ");
        expect(room({ topic: "app", id: appId })).toBe(`app:${appId}`);
        expect(room({ topic: "build", id: "b-1", appId })).toBe(`app:${appId}`);
        expect(room({ topic: "run", id: "run-1", appId })).toBe(`app:${appId}`);
        expect(room({ topic: "stack", id })).toBe(`stack:${id}`);
        expect(room({ topic: "compute", id })).toBe(`compute:${id}`);
        expect(room({ topic: "backup", id: "r", organizationId: "org-1" })).toBe("backups:org-1");
        // A Backup of an App's schedule reaches its page, which shows the schedule's latest Backup.
        expect(room({ topic: "backup", id: "r", organizationId: "org-1", appId })).toBe(`backups:org-1 app:${appId}`);
        expect(room({ topic: "domain", id: "d", organizationId: "org-1" })).toBe("domains:org-1");
        expect(room({ topic: "alert", id: "a", appId, organizationId: "org-1" })).toBe(`app:${appId} admins:org-1`);
        expect(room({ topic: "alert", id: "a", appId, organizationId: "org-1", kind: "backup" })).toBe(
            `app:${appId} admins:org-1`,
        );
        expect(room({ topic: "alert", id: "a", organizationId: "org-1", kind: "backup" })).toBe("backups:org-1");
        expect(room({ topic: "alert", id: "a", organizationId: "org-1" })).toBe("admins:org-1");
        expect(room({ topic: "organization", id: "org-1", kind: "apps" })).toBe("organization:org-1");
        // A build or run without its App, or an Organization room without its Organization, has no room.
        expect(liveChangeSchema.safeParse({ topic: "build", id: "b-1" }).success).toBe(false);
        expect(liveChangeSchema.safeParse({ topic: "domain", id: "d" }).success).toBe(false);
    });

    it("takes subscriptions to a resource by its ID and to an Organization's rooms without one", () => {
        expect(liveSubscriptionSchema.safeParse({ topic: "app", id: appId }).success).toBe(true);
        expect(liveSubscriptionSchema.safeParse({ topic: "backups" }).success).toBe(true);
        expect(liveSubscriptionSchema.safeParse({ topic: "app" }).success).toBe(false);
        expect(liveSubscriptionSchema.safeParse({ topic: "tables", id: appId }).success).toBe(false);
        expect(liveSubscriptionSchema.safeParse({ topic: "app", id: "../secrets" }).success).toBe(false);
    });

    it("reads everything a room's pages show again after changes were lost, room by room", () => {
        const refresh = (room: string) => refreshOfRoom(room).flatMap(invalidatedBy);
        expect(refresh("app:app-web")).toEqual([["app", "apps", "app-web"]]);
        expect(refresh("stack:s-1")).toEqual([["app", "stacks", "s-1"]]);
        expect(refresh("compute:c-1")).toEqual([
            ["app", "computes", "c-1"],
            ["app", "computes"],
        ]);
        expect(refresh("backups:org-1")).toEqual([["app", "backups"]]);
        expect(refresh("domains:org-1")).toEqual([["app", "domains"]]);
        expect(refresh("admins:org-1")).toEqual([["app", "alerts"]]);
        expect(refresh("organization:org-1")).toEqual([
            ["app", "projects"],
            ["app", "me"],
            ["app", "overview"],
            ["app", "team"],
            ["app", "me"],
            ["app", "overview"],
        ]);
        // A socket's own room, which Socket.IO names by its ID, has nothing to read again.
        expect(refreshOfRoom("Zx81_abc")).toEqual([]);
    });
});
