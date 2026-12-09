import type { IncomingHttpHeaders } from "node:http";
import type { Socket } from "socket.io";
import {
    type LiveSubscribeAnswer,
    type LiveSubscription,
    liveRoomName,
    liveSubscriptionSchema,
} from "@/shared/api/live";
import type { UserSession } from "@/shared/model/sim-session.model";
import { CatchUtils } from "@/shared/utils/catch.utils";
import { UserGroupUtils } from "@/shared/utils/role.utils";
import dataAccess from "../adapters/db.client";
import { toWebHeaders } from "./http-headers.utils";
import { recheckStreamAccess } from "./stream-access.utils";

type WatchPermission = (session: UserSession) => boolean;
type LiveChangesSocket = Pick<Socket, "on" | "join" | "leave" | "disconnect"> & {
    request: { headers: IncomingHttpHeaders };
    data: { userSession: UserSession };
};

async function appPermission(session: UserSession, id: string): Promise<WatchPermission | undefined> {
    const app = await dataAccess.client.app.findFirst({
        where: { id, project: { organizationId: session.organizationId } },
        select: { id: true },
    });
    return app ? (current) => UserGroupUtils.sessionHasReadAccessForApp(current, id) : undefined;
}

async function computePermission(session: UserSession, id: string): Promise<WatchPermission | undefined> {
    const compute = await dataAccess.client.compute.findFirst({
        where: { id, organizationId: session.organizationId },
        select: { id: true },
    });
    return compute ? (current) => UserGroupUtils.isAdmin(current) : undefined;
}

async function stackPermission(session: UserSession, id: string): Promise<WatchPermission | undefined> {
    const stack = await dataAccess.client.stack.findFirst({
        where: { id, organizationId: session.organizationId },
        select: { projectId: true },
    });
    return stack ? (current) => UserGroupUtils.sessionHasReadAccessToProject(current, stack.projectId) : undefined;
}

/** Undefined for a resource outside their Organization, or an unknown topic, which is refused rather than looked up. */
export async function watchPermission(
    session: UserSession,
    subscription: LiveSubscription,
): Promise<WatchPermission | undefined> {
    switch (subscription.topic) {
        case "app":
            return appPermission(session, subscription.id);
        case "compute":
            return computePermission(session, subscription.id);
        case "stack":
            return stackPermission(session, subscription.id);
        case "backups":
            return (current) => UserGroupUtils.sessionHasAccessToBackups(current);
        case "domains":
        case "admins":
            return (current) => UserGroupUtils.isAdmin(current);
        case "organization":
            return () => true;
        default:
            subscription satisfies never;
            return undefined;
    }
}

/**
 * Answers each `subscribe` with whether it joined, so a page reads again only once its rooms are joined. Every 30
 * seconds the session is read again; rooms the role can no longer read are left, and the socket disconnects once the
 * session ends. Each room keeps the permission it was joined with, so a recheck costs one session read.
 */
export function serveLiveChanges(socket: LiveChangesSocket) {
    const rooms = new Map<string, WatchPermission>();
    const join = async (input: unknown): Promise<LiveSubscribeAnswer> => {
        const subscription = liveSubscriptionSchema.safeParse(input);
        if (!subscription.success) return "refused";
        const session = socket.data.userSession;
        try {
            const mayWatch = await watchPermission(session, subscription.data);
            if (!mayWatch?.(session)) return "refused";
            const room = liveRoomName(subscription.data, session.organizationId);
            rooms.set(room, mayWatch);
            await socket.join(room);
            return "joined";
        } catch (error) {
            // Such as the database refusing a connection while every page reconnects at once: the page asks again.
            console.error("[Live changes] Joining a room failed.", error);
            return "failed";
        }
    };
    const stopRecheck = recheckStreamAccess(
        toWebHeaders(socket.request.headers),
        socket.data.userSession,
        (session) => {
            socket.data.userSession = session;
            for (const [room, mayWatch] of rooms) {
                if (mayWatch(session)) continue;
                rooms.delete(room);
                CatchUtils.detach(Promise.resolve(socket.leave(room)), "[Live changes] Leaving a room");
            }
            return true;
        },
        () => socket.disconnect(true),
    );
    socket.on("disconnect", stopRecheck);
    // The acknowledgement answers whether the room was joined: every change sent to it from then on reaches the
    // page. Socket.IO does not wait for a listener, so neither listener may reject: that would end the process.
    socket.on("subscribe", async (input: unknown, acknowledge?: unknown) => {
        const answer = await join(input);
        if (typeof acknowledge === "function") acknowledge(answer);
    });
    socket.on("unsubscribe", async (input: unknown) => {
        const subscription = liveSubscriptionSchema.safeParse(input);
        if (!subscription.success) return;
        const room = liveRoomName(subscription.data, socket.data.userSession.organizationId);
        rooms.delete(room);
        await Promise.resolve(socket.leave(room)).catch((error: unknown) =>
            console.error("[Live changes] Leaving a room failed.", error),
        );
    });
}
