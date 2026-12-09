// What a drill reads off a guest while the mesh changes under it: the gaps in a running ping, the stalls in a running
// iperf3, and whether WireGuard handshook with a peer.

/** The answers of a `ping -D` (each stamped `[seconds]`) and the longest gap between two of them, in seconds. */
export function pingGaps(output) {
    const replies = [...output.matchAll(/^\[(\d+\.\d+)\].*icmp_seq=\d+/gm)].map((match) => Number(match[1]));
    return { replies: replies.length, gap: Math.max(...replies.slice(1).map((at, index) => at - replies[index])) };
}

/** The longest run of an iperf3 `--json` report's intervals that carried no data, in seconds. */
export function longestStall(intervals) {
    let stalled = 0;
    let longest = 0;
    for (const { sum } of intervals) {
        stalled = sum.bytes === 0 ? stalled + sum.seconds : 0;
        longest = Math.max(longest, stalled);
    }
    return longest;
}

/**
 * Whether a peer of `wg show wg0 dump` (its latest handshake in epoch seconds, 0 for none) handshook at or after
 * `sinceMs`, in epoch milliseconds; by default, whether it handshook at all.
 */
export const handshookSince = (peer, sinceMs = 1) => (peer?.handshake ?? 0) * 1000 >= sinceMs;
