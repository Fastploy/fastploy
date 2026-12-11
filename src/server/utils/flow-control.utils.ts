import type { Socket } from "socket.io";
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

/**
 * For what a browser gets through Socket.IO, which keeps everything a slow browser has not read: `source` waits until
 * the connection took it. `sending` is called before each send with its bytes, and `stop` once nothing more is sent.
 */
export function pauseWhileUnread(
    { conn }: { conn: Pick<Socket["conn"], "on" | "off"> },
    source: { pause(): void; resume(): void },
) {
    let unread = 0;
    const taken = () => {
        if (unread > MAX_UNREAD_BYTES) source.resume();
        unread = 0;
    };
    conn.on("drain", taken);
    return {
        sending(bytes: number) {
            unread += bytes;
            if (unread > MAX_UNREAD_BYTES) source.pause();
        },
        stop() {
            conn.off("drain", taken);
            source.resume();
        },
    };
}
