import { type Query, type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import type { KeyPrefix } from "@/shared/api/keys";
import { type LiveSubscription, liveChangeSchema } from "@/shared/api/live";
import { invalidatedBy } from "@/shared/api/live-invalidation";
import { CatchUtils } from "@/shared/utils/catch.utils";
import { liveChangesSocket } from "@/web/lib/sockets/sockets";
import { attachLiveRooms, joinLiveRoom, type LiveSocket, leaveLiveRoom, onLiveRoomsRead } from "./live-rooms";

/** How long a burst of changes to one key is gathered before the key is read again. */
const BURST_MS = 300;

/** The rooms one query key needs: its resource's, or the Organization room its list hears from. */
function subscriptionsOfKey(key: readonly unknown[]): LiveSubscription[] {
    const [surface, collection, id] = key;
    if (surface !== "app") return [];
    const resource = typeof id === "string" ? id : undefined;
    switch (collection) {
        case "apps":
            return resource ? [{ topic: "app", id: resource }] : [];
        case "stacks":
            return resource ? [{ topic: "stack", id: resource }] : [];
        case "computes":
            return resource ? [{ topic: "compute", id: resource }] : [];
        case "backups":
            return [{ topic: "backups" }];
        case "domains":
            return [{ topic: "domains" }];
        case "alerts":
            // App Alerts come through their Apps' rooms; the rest to admins or those with backup access.
            return [{ topic: "admins" }, { topic: "backups" }];
        case "me":
        case "projects":
        case "team":
            return [{ topic: "organization" }];
        default:
            return [];
    }
}

/**
 * The Apps a Project's canvas lists: their status, such as a rollout that ended, changes in each App's room, which the
 * canvas's own key does not name.
 */
function appsOnCanvas(query: Pick<Query, "queryKey" | "state">): string[] {
    const [surface, collection, , view] = query.queryKey;
    if (surface !== "app" || collection !== "projects" || view !== "canvas") return [];
    const apps = (query.state.data as { apps?: { id: string }[] } | undefined)?.apps ?? [];
    return apps.map(({ id }) => id);
}

/** The key prefixes of the canvases that list the App. */
function canvasesListing(queries: Pick<Query, "queryKey" | "state">[], appId: string): KeyPrefix[] {
    const prefixes: KeyPrefix[] = [];
    for (const query of queries)
        for (const id of appsOnCanvas(query)) if (id === appId) prefixes.push(query.queryKey.slice(0, 4));
    return prefixes;
}

/** The rooms one query needs: its key's, and those of the Apps a canvas lists. */
function subscriptionsOfQuery(query: Pick<Query, "queryKey" | "state">): LiveSubscription[] {
    return [
        ...subscriptionsOfKey(query.queryKey),
        ...appsOnCanvas(query).map((id): LiveSubscription => ({ topic: "app", id })),
    ];
}

function unique(subscriptions: LiveSubscription[]): LiveSubscription[] {
    const rooms = new Map<string, LiveSubscription>();
    for (const subscription of subscriptions) rooms.set(JSON.stringify(subscription), subscription);
    return [...rooms.values()];
}

/** Every room the given query keys need, each once, in the order they first appear. */
export function subscriptionsFor(queryKeys: readonly (readonly unknown[])[]): LiveSubscription[] {
    return unique(queryKeys.flatMap(subscriptionsOfKey));
}

/** Joins the rooms the cache's watched queries need and invalidates what changes; returns what undoes it. */
function connectLiveQueries(queryClient: QueryClient, socket: LiveSocket) {
    const cache = queryClient.getQueryCache();
    const joined = new Map<string, LiveSubscription>();
    const sync = () => {
        const watched = cache.getAll().filter((query) => query.getObserversCount() > 0);
        const wanted = new Map(
            unique(watched.flatMap(subscriptionsOfQuery)).map((room) => [JSON.stringify(room), room]),
        );
        for (const [key, room] of joined)
            if (!wanted.has(key)) {
                joined.delete(key);
                leaveLiveRoom(socket, room);
            }
        for (const [key, room] of wanted)
            if (!joined.has(key)) {
                joined.set(key, room);
                joinLiveRoom(socket, room);
            }
    };
    const timers = new Map<string, ReturnType<typeof setTimeout>>();
    const onChanged = (received: unknown) => {
        const change = liveChangeSchema.safeParse(received);
        if (!change.success) return;
        // Most App changes do not name their Project: the canvases listing the App read again too.
        const { data } = change;
        const canvases = data.topic === "app" ? canvasesListing(cache.getAll(), data.id) : [];
        for (const prefix of [...invalidatedBy(data), ...canvases]) {
            const key = JSON.stringify(prefix);
            clearTimeout(timers.get(key));
            timers.set(
                key,
                setTimeout(() => {
                    timers.delete(key);
                    void queryClient.invalidateQueries({ queryKey: prefix });
                }, BURST_MS),
            );
        }
    };
    // Changes sent before a room was joined, on this connection or while the page was disconnected, were not heard:
    // once the server joined a room, the queries it covers read again.
    const stopReading = onLiveRoomsRead((reads) => {
        const rooms = new Set(reads.map(({ subscription }) => JSON.stringify(subscription)));
        const readAgain = queryClient.invalidateQueries({
            predicate: (query) =>
                subscriptionsOfQuery(query).some((subscription) => rooms.has(JSON.stringify(subscription))),
        });
        CatchUtils.detach(readAgain, "[Live changes] Reading what a joined room covers");
    });
    const stopWatching = cache.subscribe((event) => {
        // A canvas's rooms follow the Apps it lists, so a read can change them.
        if (event.type === "observerAdded" || event.type === "observerRemoved" || event.type === "removed") sync();
        else if (event.type === "updated" && event.action.type === "success" && appsOnCanvas(event.query).length > 0)
            sync();
    });
    attachLiveRooms(socket);
    socket.on("changed", onChanged);
    if (!socket.connected) socket.connect();
    sync();
    return () => {
        stopWatching();
        stopReading();
        for (const room of joined.values()) leaveLiveRoom(socket, room);
        socket.off("changed", onChanged);
        for (const timer of timers.values()) clearTimeout(timer);
    };
}

/**
 * Keeps mounted queries live: it joins the rooms their keys need and leaves those no query needs any more, and when
 * a change arrives it invalidates the key prefixes the change makes stale (src/shared/api/live-invalidation), once per
 * burst of 300 ms. React updates the same components in place, so nothing re-animates. Once the server joined a
 * room, on the first connection, later or after a reconnect, the queries it covers read again, since changes sent
 * before were not heard (`live-rooms.ts`).
 */
export function useLiveChanges(enabled: boolean, socket: LiveSocket = liveChangesSocket) {
    const queryClient = useQueryClient();
    useEffect(() => (enabled ? connectLiveQueries(queryClient, socket) : undefined), [enabled, queryClient, socket]);
}
