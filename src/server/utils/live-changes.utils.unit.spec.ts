const db = vi.hoisted(() => ({ compute: vi.fn(), stack: vi.fn(), app: vi.fn() }));
const getFromHeaders = vi.hoisted(() => vi.fn());
vi.mock("../adapters/db.client", () => ({
    default: {
        client: { compute: { findFirst: db.compute }, stack: { findFirst: db.stack }, app: { findFirst: db.app } },
    },
}));
vi.mock("../auth/user-session.service", () => ({ default: { getFromHeaders } }));

import { liveSubscriptionSchema } from "@/shared/api/live";
import type { UserSession } from "@/shared/model/sim-session.model";
import { liveChangeSignal } from "../signals/live-change.signal";
import { liveChanges } from "./live-changes.utils";
import { serveLiveChanges, watchPermission } from "./live-changes-socket.utils";

const id = "0f5c1f2e-8f3b-4f0e-9d7a-2b1c3d4e5f60";
const appId = "app-web-170e0559";
const admin = {
    userId: "user-1",
    organizationId: "org-1",
    organizationRole: "admin",
} as unknown as UserSession;
const member = {
    userId: "user-1",
    organizationId: "org-1",
    userGroup: { name: "Developers", roleProjectPermissions: [] },
} as unknown as UserSession;
/** The same person, demoted to a role that reads the App and its project but no Compute. */
const appReader = {
    ...member,
    userGroup: {
        name: "Developers",
        roleProjectPermissions: [
            {
                projectId: "project-1",
                readApps: true,
                writeApps: false,
                roleAppPermissions: [],
                project: { apps: [{ id: appId }] },
            },
        ],
    },
} as unknown as UserSession;

describe("live changes", () => {
    beforeEach(() => vi.clearAllMocks());

    it("publishes a change through PostgreSQL, which both the API and the worker send", () => {
        liveChanges.publish({ topic: "stack", id });
        expect(liveChangeSignal.publish).toHaveBeenCalledWith({ topic: "stack", id });
    });

    it("listens for changes and reconnects until the subscriber unsubscribes", async () => {
        const stop = vi.fn(async () => undefined);
        vi.mocked(liveChangeSignal.listen).mockResolvedValueOnce(stop);
        const listener = vi.fn();
        const reconnected = vi.fn();

        const unsubscribe = liveChanges.subscribe(listener, reconnected);

        expect(liveChangeSignal.listen).toHaveBeenCalledWith(listener, reconnected);
        unsubscribe();
        await vi.waitFor(() => expect(stop).toHaveBeenCalledOnce());
    });

    it("refuses to publish a change its room or invalidation could not read", () => {
        const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
        liveChanges.publish({ topic: "build", id: "build-1" } as never);
        error.mockRestore();
        expect(liveChangeSignal.publish).not.toHaveBeenCalled();
    });

    it("lets only organization admins watch a Compute of their organization", async () => {
        db.compute.mockResolvedValue({ id });
        const permission = await watchPermission(admin, { topic: "compute", id });
        expect(db.compute).toHaveBeenCalledWith({ where: { id, organizationId: "org-1" }, select: { id: true } });
        expect(permission?.(admin)).toBe(true);
        expect(permission?.(member)).toBe(false);
        db.compute.mockResolvedValue(null);
        await expect(watchPermission(admin, { topic: "compute", id })).resolves.toBeUndefined();
    });

    it("lets people with read access to a Stack's project watch it, and refuses Stacks outside the organization", async () => {
        db.stack.mockResolvedValue({ projectId: "project-1" });
        const permission = await watchPermission(member, { topic: "stack", id });
        expect(db.stack).toHaveBeenCalledWith({ where: { id, organizationId: "org-1" }, select: { projectId: true } });
        expect(permission?.(appReader)).toBe(true);
        expect(permission?.(member)).toBe(false);
        db.stack.mockResolvedValue(null);
        await expect(watchPermission(admin, { topic: "stack", id })).resolves.toBeUndefined();
    });

    it("lets members watch an App of their organization, whose ids are slugs", async () => {
        expect(liveSubscriptionSchema.safeParse({ topic: "app", id: appId }).success).toBe(true);
        expect(liveSubscriptionSchema.safeParse({ topic: "app", id: "../secrets" }).success).toBe(false);
        db.app.mockResolvedValue({ id: appId });
        const permission = await watchPermission(member, { topic: "app", id: appId });
        expect(db.app).toHaveBeenCalledWith({
            where: { id: appId, project: { organizationId: "org-1" } },
            select: { id: true },
        });
        expect(permission?.(appReader)).toBe(true);
        expect(permission?.(member)).toBe(false);
        db.app.mockResolvedValue(null);
        await expect(watchPermission(admin, { topic: "app", id: appId })).resolves.toBeUndefined();
    });
});

describe("the Organization's rooms", () => {
    it("lets only those with backup access hear of backups, only admins of Domains and admin Alerts, and every member of the Organization", async () => {
        const may = async (session: UserSession, topic: "backups" | "domains" | "admins" | "organization") =>
            (await watchPermission(session, { topic }))?.(session) ?? false;
        expect(await may(admin, "backups")).toBe(true);
        expect(await may(member, "backups")).toBe(false);
        expect(await may(admin, "domains")).toBe(true);
        expect(await may(member, "domains")).toBe(false);
        expect(await may(admin, "admins")).toBe(true);
        expect(await may(member, "admins")).toBe(false);
        expect(await may(member, "organization")).toBe(true);
        // Nothing is looked up: the room is the person's own Organization.
        expect(db.stack).not.toHaveBeenCalled();
    });

    it("refuses a topic it does not know instead of looking it up as a Stack", async () => {
        await expect(watchPermission(admin, { topic: "tables", id } as never)).resolves.toBeUndefined();
        expect(db.stack).not.toHaveBeenCalled();
    });
});

describe("serveLiveChanges", () => {
    function connect(session: UserSession) {
        const handlers = new Map<string, (...args: unknown[]) => unknown>();
        const socket = {
            request: { headers: { cookie: "session=1" } },
            data: { userSession: session },
            rooms: new Set<string>(),
            on: vi.fn((event: string, handler: (...args: unknown[]) => unknown) => handlers.set(event, handler)),
            join: vi.fn(async (room: string) => {
                socket.rooms.add(room);
            }),
            leave: vi.fn(async (room: string) => {
                socket.rooms.delete(room);
            }),
            disconnect: vi.fn(() => handlers.get("disconnect")?.("server namespace disconnect")),
            receive: async (event: string, input: unknown, acknowledge?: (answer: string) => void) =>
                handlers.get(event)?.(input, acknowledge),
        };
        serveLiveChanges(socket as never);
        return socket;
    }

    beforeEach(() => {
        vi.clearAllMocks();
        vi.useFakeTimers();
        db.app.mockResolvedValue({ id: appId });
        db.compute.mockResolvedValue({ id });
        db.stack.mockResolvedValue({ projectId: "project-1" });
    });
    afterEach(() => {
        vi.clearAllTimers();
        vi.useRealTimers();
    });

    it("joins a room only for resources the viewer may watch", async () => {
        const socket = connect(appReader);
        await socket.receive("subscribe", { topic: "app", id: appId });
        await socket.receive("subscribe", { topic: "stack", id });
        await socket.receive("subscribe", { topic: "compute", id });
        await socket.receive("subscribe", { topic: "app", id: "../secrets" });
        await socket.receive("subscribe", { topic: "domains" });
        await socket.receive("subscribe", { topic: "organization" });
        db.app.mockResolvedValue(null);
        await socket.receive("subscribe", { topic: "app", id: "app-other-1" });

        expect([...socket.rooms]).toEqual([`app:${appId}`, `stack:${id}`, "organization:org-1"]);
        // A page that waits for its rooms hears whether each was joined.
        const acknowledge = vi.fn();
        await socket.receive("subscribe", { topic: "stack", id }, acknowledge);
        await socket.receive("subscribe", { topic: "compute", id }, acknowledge);
        await socket.receive("subscribe", { topic: "nope" }, acknowledge);
        expect(acknowledge.mock.calls).toEqual([["joined"], ["refused"], ["refused"]]);
        await socket.receive("unsubscribe", { topic: "stack", id });
        await socket.receive("unsubscribe", { topic: "nope", id });
        expect([...socket.rooms]).toEqual([`app:${appId}`, "organization:org-1"]);
    });

    it("leaves the rooms a changed role can no longer read at the next recheck", async () => {
        getFromHeaders.mockResolvedValue(admin);
        const socket = connect(admin);
        await socket.receive("subscribe", { topic: "compute", id });
        await socket.receive("subscribe", { topic: "app", id: appId });
        await socket.receive("unsubscribe", { topic: "app", id: appId });
        await socket.receive("subscribe", { topic: "app", id: appId });
        expect(socket.rooms).toEqual(new Set([`compute:${id}`, `app:${appId}`]));

        await vi.advanceTimersByTimeAsync(30_000);
        expect(socket.rooms.size).toBe(2);

        getFromHeaders.mockResolvedValue(appReader);
        await vi.advanceTimersByTimeAsync(30_000);
        expect(getFromHeaders).toHaveBeenCalledWith(expect.any(Headers), { recheck: true });
        expect(getFromHeaders.mock.calls[0][0].get("cookie")).toBe("session=1");
        expect([...socket.rooms]).toEqual([`app:${appId}`]);
        expect(socket.leave).toHaveBeenCalledWith(`compute:${id}`);
        expect(socket.data.userSession).toBe(appReader);
        expect(socket.disconnect).not.toHaveBeenCalled();
        // Rechecks judge the rooms by the fresh session alone; no resource is queried again.
        expect(db.app).toHaveBeenCalledTimes(2);
        expect(db.compute).toHaveBeenCalledOnce();

        // Later subscriptions are judged by the current role, not the one the socket connected with.
        await socket.receive("subscribe", { topic: "compute", id });
        expect([...socket.rooms]).toEqual([`app:${appId}`]);
    });

    it.each([
        ["the session ended or the member was removed", null],
        ["another Organization is active", { ...admin, organizationId: "org-2" }],
    ])("disconnects once %s", async (_, session) => {
        getFromHeaders.mockResolvedValue(session);
        const socket = connect(admin);
        await socket.receive("subscribe", { topic: "compute", id });

        await vi.advanceTimersByTimeAsync(30_000);
        expect(socket.disconnect).toHaveBeenCalledExactlyOnceWith(true);
        expect(vi.getTimerCount()).toBe(0);
    });

    it("answers that a join failed when reading the permission fails, and never lets the error escape", async () => {
        const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
        onTestFinished(() => error.mockRestore());
        const socket = connect(admin);
        db.app.mockRejectedValueOnce(new Error("too many clients already"));
        const acknowledge = vi.fn();

        // Socket.IO does not wait for its listeners: a rejection would be unhandled, and end the API's process.
        await expect(socket.receive("subscribe", { topic: "app", id: appId }, acknowledge)).resolves.toBeUndefined();
        expect(acknowledge).toHaveBeenCalledExactlyOnceWith("failed");
        expect(socket.rooms.size).toBe(0);
        expect(error).toHaveBeenCalledWith("[Live changes] Joining a room failed.", expect.any(Error));

        // Without an acknowledgement, too.
        db.app.mockRejectedValueOnce(new Error("too many clients already"));
        await expect(socket.receive("subscribe", { topic: "app", id: appId })).resolves.toBeUndefined();
        socket.leave.mockRejectedValueOnce(new Error("adapter gone"));
        await expect(socket.receive("unsubscribe", { topic: "app", id: appId })).resolves.toBeUndefined();

        await socket.receive("subscribe", { topic: "app", id: appId }, acknowledge);
        expect(acknowledge).toHaveBeenLastCalledWith("joined");
    });

    it("stops rechecking once the viewer disconnects", async () => {
        getFromHeaders.mockResolvedValue(admin);
        const socket = connect(admin);
        await socket.receive("disconnect", "client namespace disconnect");

        await vi.advanceTimersByTimeAsync(60_000);
        expect(getFromHeaders).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
    });
});
