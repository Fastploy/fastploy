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
        case "overview":
        case "monitoring":
            return [{ topic: "organization" }];
        default:
            return [];
    }
}

type Watched = Pick<Query, "queryKey" | "state">;
type DomainRow = { appDomains: { app: { id: string } }[] };
type DomainsAnswer = DomainRow[] | { domains: DomainRow[]; builtIn: DomainRow[] };

/** `/domains` answers the Domains and the built-in domains, `/domains/checked` the Domains alone. */
function appsOfDomains(answer: DomainsAnswer | undefined): string[] {
    if (!answer) return [];
    const rows = Array.isArray(answer) ? answer : [...answer.domains, ...answer.builtIn];
    return rows.flatMap(({ appDomains }) => appDomains.map(({ app }) => app.id));
}

/**
 * The Apps a list shows the state of. Their changes reach only each App's room, which the list's own key does not
 * name: a Project's canvas shows their status, such as a rollout that ended, the Domains page their App domains,
 * such as one secured once its App deployed, and a Deployment's page its App's Deployment as it moves on.
 */
function appsListed(query: Watched): string[] {
    const [surface, collection, id, view] = query.queryKey;
    if (surface !== "app") return [];
    if (collection === "projects" && view === "canvas")
        return ((query.state.data as { apps?: { id: string }[] } | undefined)?.apps ?? []).map(({ id }) => id);
    if (collection === "domains") return appsOfDomains(query.state.data as DomainsAnswer | undefined);
    if (collection === "deployments" && typeof id === "string") {
        const appId = (query.state.data as { app?: { id?: string } } | undefined)?.app?.id;
        return appId ? [appId] : [];
    }
    return [];
}

/** A successful read can also empty a list and release its last room. */
function listsApps({ queryKey: [surface, collection, id, view] }: Watched) {
    return (
        surface === "app" &&
        (collection === "domains" ||
            (collection === "projects" && view === "canvas") ||
            (collection === "deployments" && typeof id === "string"))
    );
}

/** The keys of the lists that show the App. */
function listsShowing(queries: Watched[], appId: string): KeyPrefix[] {
    return queries.filter((query) => new Set(appsListed(query)).has(appId)).map((query) => query.queryKey);
}

/** The rooms one query needs: its key's, and those of the Apps it lists. */
function subscriptionsOfQuery(query: Watched): LiveSubscription[] {
    return [
        ...subscriptionsOfKey(query.queryKey),
        ...appsListed(query).map((id): LiveSubscription => ({ topic: "app", id })),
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

/** Finish a slow read before refreshing that key again. Changes during it need only one more read. */
function liveReads(client: QueryClient) {
    const timers = new Map<string, ReturnType<typeof setTimeout>>();
    const reading = new Set<string>();
    const again = new Set<string>();
    function schedule(prefix: KeyPrefix) {
        const key = JSON.stringify(prefix);
        if (timers.has(key)) return;
        if (reading.has(key)) {
            again.add(key);
            return;
        }
        timers.set(
            key,
            setTimeout(() => {
                timers.delete(key);
                reading.add(key);
                const read = client.invalidateQueries({ queryKey: prefix }).finally(() => {
                    reading.delete(key);
                    if (again.delete(key)) schedule(prefix);
                });
                CatchUtils.detach(read, "[Live changes] Refreshing a changed query");
            }, BURST_MS),
        );
    }
    return {
        schedule,
        clear() {
            again.clear();
            for (const timer of timers.values()) clearTimeout(timer);
        },
    };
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
    const reads = liveReads(queryClient);
    const onChanged = (received: unknown) => {
        const change = liveChangeSchema.safeParse(received);
        if (!change.success) return;
        // Most App changes do not name their Project: the lists showing the App read again too.
        const { data } = change;
        const lists = data.topic === "app" ? listsShowing(cache.getAll(), data.id) : [];
        for (const prefix of [...invalidatedBy(data), ...lists]) reads.schedule(prefix);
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
        // A list's rooms follow the Apps it shows, so a read can change them.
        if (event.type === "observerAdded" || event.type === "observerRemoved" || event.type === "removed") sync();
        else if (event.type === "updated" && event.action.type === "success" && listsApps(event.query)) sync();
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
        reads.clear();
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
