import { describe, expect, it } from "vitest";
import { handshookSince, longestStall, pingGaps } from "./measure.mjs";

describe("pingGaps", () => {
    it("counts the answers of ping -D and the longest gap between two of them", () => {
        const output = [
            "PING 10.192.99.4 (10.192.99.4) 56(84) bytes of data.",
            "[1765300000.100000] 64 bytes from 10.192.99.4: icmp_seq=1 ttl=64 time=0.51 ms",
            "[1765300000.200000] 64 bytes from 10.192.99.4: icmp_seq=2 ttl=64 time=0.48 ms",
            "[1765300000.950000] 64 bytes from 10.192.99.4: icmp_seq=9 ttl=64 time=0.50 ms",
            "[1765300001.050000] 64 bytes from 10.192.99.4: icmp_seq=10 ttl=64 time=0.49 ms",
            "",
            "--- 10.192.99.4 ping statistics ---",
        ].join("\n");
        const { replies, gap } = pingGaps(output);
        expect(replies).toBe(4);
        expect(gap).toBeCloseTo(0.75, 6);
    });

    it("reads no gap from a ping without two answers", () => {
        expect(pingGaps("[1765300000.100000] 64 bytes from 10.192.99.4: icmp_seq=1 ttl=64 time=0.51 ms")).toEqual({
            replies: 1,
            gap: Number.NEGATIVE_INFINITY,
        });
        expect(pingGaps("ping: connect: Network is unreachable")).toEqual({
            replies: 0,
            gap: Number.NEGATIVE_INFINITY,
        });
    });
});

describe("longestStall", () => {
    const interval = (bytes, seconds = 0.2) => ({ sum: { bytes, seconds } });

    it("adds up consecutive intervals without data and keeps the longest run", () => {
        expect(
            longestStall([
                interval(1000),
                interval(0),
                interval(0),
                interval(500),
                interval(0, 0.3),
                interval(0, 0.3),
                interval(0, 0.3),
                interval(800),
            ]),
        ).toBeCloseTo(0.9, 6);
    });

    it("is zero when every interval carried data, or there is none", () => {
        expect(longestStall([interval(1), interval(2)])).toBe(0);
        expect(longestStall([])).toBe(0);
    });
});

describe("handshookSince", () => {
    it("holds for any handshake by default, and never for a peer without one or a missing peer", () => {
        expect(handshookSince({ handshake: 1765300000 })).toBe(true);
        expect(handshookSince({ handshake: 0 })).toBe(false);
        expect(handshookSince(undefined)).toBe(false);
    });

    it("holds only for a handshake at or after the time given in milliseconds", () => {
        expect(handshookSince({ handshake: 1765300000 }, 1765300000_000)).toBe(true);
        expect(handshookSince({ handshake: 1765300000 }, 1765300000_001)).toBe(false);
        expect(handshookSince(undefined, 1765300000_000)).toBe(false);
    });
});
