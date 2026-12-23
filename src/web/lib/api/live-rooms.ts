import type { Socket } from "socket.io-client";
import type { LiveSubscribeAnswer, LiveSubscription } from "@/shared/api/live";

/** The part of the `/live-changes` socket (socket.io-client) live changes use. */
export type LiveSocket = Pick<Socket, "id" | "connected" | "active" | "emit" | "on" | "off" | "connect">;

/** How long a join waits for the server's answer before it asks again. */
const ANSWER_TIMEOUT_MS = 5_000;
/** The first wait before asking again for a room whose join failed; it doubles up to the second. */
const FIRST_RETRY_MS = 1_000;
const MAX_RETRY_MS = 30_000;
/** How long, at most, a page waits after a reconnect before it reads, so pages do not all read at once. */
const RECONNECT_JITTER_MS = 3_000;
/** How long the rooms joined together are gathered, so a page that joins many reads what they cover once. */
const JOINED_BURST_MS = 75;
/** The first wait before connecting again after the server refused or ended the connection; it doubles. */
const FIRST_CONNECT_RETRY_MS = 2_000;
const MAX_CONNECT_RETRY_MS = 60_000;

/** A room whose pages should read what it covers, and whether a reconnect is why. */
export type LiveRoomRead = { subscription: LiveSubscription; reconnected: boolean };

type Room = {
    subscription: LiveSubscription;
    /** Count of the page's users: the server keeps one membership per socket. */
    users: number;
    /** The connection the server joined the room on. */
    joinedOn?: string;
    retry?: ReturnType<typeof setTimeout>;
};

/**
 * The rooms this page has joined, counted per user: the server keeps one membership per socket, so a room is left
 * only when nothing on the page needs it any more, whether a query (`useLiveChanges`) or `useLiveRefresh`.
 */
const rooms = new Map<string, Room>();
const readers = new Set<(reads: LiveRoomRead[]) => void>();
const reads = { pending: new Map<string, LiveRoomRead>(), notBefore: 0, waitingForVisible: false } as {
    pending: Map<string, LiveRoomRead>;
    notBefore: number;
    waitingForVisible: boolean;
    /** When the burst being gathered is read, set by its first room. */
    due?: number;
    timer?: ReturnType<typeof setTimeout>;
};
let attached:
    | {
          socket: LiveSocket;
          seenConnection: boolean;
          connectTries: number;
          connectTimer?: ReturnType<typeof setTimeout>;
          detach: () => void;
      }
    | undefined;

const keyOf = (subscription: LiveSubscription) => JSON.stringify(subscription);

const pageHidden = () => typeof document !== "undefined" && document.visibilityState === "hidden";

function onVisible() {
    if (pageHidden()) return;
    document.removeEventListener("visibilitychange", onVisible);
    reads.waitingForVisible = false;
    flushReads();
}

/** Tells the readers which rooms to read, once the page is visible. */
function flushReads() {
    reads.due = undefined;
    if (pageHidden()) {
        if (!reads.waitingForVisible) document.addEventListener("visibilitychange", onVisible);
        reads.waitingForVisible = true;
        return;
    }
    const due = [...reads.pending.values()];
    reads.pending.clear();
    if (due.length > 0) for (const reader of readers) reader(due);
}

function requestRead(key: string, read: LiveRoomRead) {
    const earlier = reads.pending.get(key);
    reads.pending.set(key, { ...read, reconnected: read.reconnected || (earlier?.reconnected ?? false) });
    // Counted from the first room of the burst, so a trickle of joins never holds its read back.
    reads.due = Math.max(reads.due ?? Date.now() + JOINED_BURST_MS, reads.notBefore);
    clearTimeout(reads.timer);
    reads.timer = setTimeout(flushReads, reads.due - Date.now());
}

/**
 * Asks the server to join the room on the socket's current connection until it answers: a room it joined is read
 * (changes before the join were not heard), one whose join failed or went unanswered is asked for again with a
 * growing wait, and one it refused is left. After a reconnect, a room the server has not answered for within 5 s is
 * read anyway, and read again once it is joined.
 */
function join(socket: LiveSocket, key: string, room: Room, reconnected: boolean) {
    const connection = socket.id;
    clearTimeout(room.retry);
    room.joinedOn = undefined;
    let readUnanswered = reconnected;
    const current = () => rooms.get(key) === room && socket.connected && socket.id === connection;
    const retryLater = (wait: number) => {
        room.retry = setTimeout(() => attempt(Math.min(wait * 2, MAX_RETRY_MS)), wait);
    };
    const attempt = (wait: number) => {
        if (!current()) return;
        let settled = false;
        const timer = setTimeout(() => {
            if (settled || !current()) return;
            settled = true;
            if (readUnanswered) requestRead(key, { subscription: room.subscription, reconnected });
            readUnanswered = false;
            retryLater(wait);
        }, ANSWER_TIMEOUT_MS);
        socket.emit("subscribe", room.subscription, (answer: LiveSubscribeAnswer) => {
            clearTimeout(timer);
            if (rooms.get(key) !== room || socket.id !== connection) return;
            if (answer === "joined") {
                if (room.joinedOn === connection) return;
                clearTimeout(room.retry);
                room.joinedOn = connection;
                requestRead(key, { subscription: room.subscription, reconnected });
                return;
            }
            if (settled) return;
            settled = true;
            // A refused room stays refused for this session: asking again would only be refused again.
            if (answer === "failed") retryLater(wait);
        });
    };
    attempt(FIRST_RETRY_MS);
}

function connectLater(state: NonNullable<typeof attached>) {
    clearTimeout(state.connectTimer);
    const wait = Math.min(MAX_CONNECT_RETRY_MS, FIRST_CONNECT_RETRY_MS * 2 ** state.connectTries);
    state.connectTries += 1;
    state.connectTimer = setTimeout(() => {
        if (!state.socket.connected) state.socket.connect();
    }, wait);
}

/**
 * Follows the socket's connections, once per socket: each joins every room again, and a reconnect makes the pages
 * read after a pause of up to 3 s of their own. Socket.IO does not connect again by itself after the server refused
 * the handshake, as when reading the session failed, or ended the connection: this does, with a growing wait.
 */
export function attachLiveRooms(socket: LiveSocket) {
    if (attached?.socket === socket) return;
    attached?.detach();
    const state: NonNullable<typeof attached> = {
        socket,
        seenConnection: socket.connected,
        connectTries: 0,
        detach: () => {
            clearTimeout(state.connectTimer);
            socket.off("connect", onConnect);
            socket.off("connect_error", onConnectError);
            socket.off("disconnect", onDisconnect);
        },
    };
    const onConnect = () => {
        const reconnected = state.seenConnection;
        state.seenConnection = true;
        state.connectTries = 0;
        clearTimeout(state.connectTimer);
        if (reconnected) reads.notBefore = Date.now() + Math.random() * RECONNECT_JITTER_MS;
        for (const [key, room] of rooms) join(socket, key, room, reconnected);
    };
    const onConnectError = () => {
        if (!socket.active) connectLater(state);
    };
    const onDisconnect = (reason: unknown) => {
        for (const room of rooms.values()) {
            clearTimeout(room.retry);
            room.joinedOn = undefined;
        }
        if (reason === "io server disconnect") connectLater(state);
    };
    socket.on("connect", onConnect);
    socket.on("connect_error", onConnectError);
    socket.on("disconnect", onDisconnect);
    attached = state;
}

export function joinLiveRoom(socket: LiveSocket, subscription: LiveSubscription) {
    attachLiveRooms(socket);
    const key = keyOf(subscription);
    const existing = rooms.get(key);
    if (existing) {
        existing.users += 1;
        return;
    }
    const room: Room = { subscription, users: 1 };
    rooms.set(key, room);
    if (socket.connected) join(socket, key, room, false);
}

export function leaveLiveRoom(socket: LiveSocket, subscription: LiveSubscription) {
    const key = keyOf(subscription);
    const room = rooms.get(key);
    if (!room) return;
    room.users -= 1;
    if (room.users > 0) return;
    clearTimeout(room.retry);
    rooms.delete(key);
    reads.pending.delete(key);
    if (socket.connected) socket.emit("unsubscribe", subscription);
}

/**
 * Calls `reader` with the rooms whose pages should read what they cover: each room once the server joined it, as
 * changes before were not heard, whether on the first connection, for a room joined later, or after a reconnect.
 * Returns what stops it.
 */
export function onLiveRoomsRead(reader: (reads: LiveRoomRead[]) => void): () => void {
    readers.add(reader);
    return () => void readers.delete(reader);
}

/** Forgets every room and connection, for specs that start from none. */
export function resetLiveRooms() {
    for (const room of rooms.values()) clearTimeout(room.retry);
    rooms.clear();
    readers.clear();
    clearTimeout(reads.timer);
    reads.due = undefined;
    reads.pending.clear();
    reads.notBefore = 0;
    if (reads.waitingForVisible && typeof document !== "undefined")
        document.removeEventListener("visibilitychange", onVisible);
    reads.waitingForVisible = false;
    attached?.detach();
    attached = undefined;
}
