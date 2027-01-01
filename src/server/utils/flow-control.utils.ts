import type { RawData, WebSocket } from "ws";

/** What one side may leave unread before the other side waits. */
const MAX_UNREAD_BYTES = 1024 * 1024;

/**
 * Sends `to` what `from` says, and stops reading `from` while `to` reads more slowly, so a dump of any size passes
 * through without being held here.
 */
export function relay(from: WebSocket, to: WebSocket) {
    from.on("message", (data: RawData) => {
        if (to.readyState !== to.OPEN) return;
        to.send(data, { binary: true }, () => {
            if (to.bufferedAmount <= MAX_UNREAD_BYTES) from.resume();
        });
        if (to.bufferedAmount > MAX_UNREAD_BYTES) from.pause();
    });
    // A paused WebSocket never reads the other end's answer to its close.
    to.on("close", () => from.resume());
}

/** Every shell on the connection drains together, but only a shell with too much unread output needs to pause. */
export function pauseWhileUnread(source: { pause(): void; resume(): void }) {
    let unread = 0;
    return {
        drained() {
            const paused = unread > MAX_UNREAD_BYTES;
            unread = 0;
            if (paused) source.resume();
        },
        sending(bytes: number) {
            unread += bytes;
            if (unread > MAX_UNREAD_BYTES) source.pause();
        },
        stop() {
            unread = 0;
            source.resume();
        },
    };
}
