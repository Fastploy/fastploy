import { describe, expect, it } from "vitest";
import { addReadings, REPLICA_READINGS } from "./use-replica-cpu";

describe("addReadings", () => {
    it("adds each answer's reading to its Replica's line, keeping a Replica the answer leaves out", () => {
        const first = addReadings(new Map(), [
            { replicaId: "a", cpuCores: 0.1 },
            { replicaId: "b", cpuCores: 0.2 },
        ]);
        const second = addReadings(first, [{ replicaId: "a", cpuCores: 0.3 }]);
        expect(second).toEqual(
            new Map([
                ["a", [0.1, 0.3]],
                ["b", [0.2]],
            ]),
        );
        // The line it was given stays as it was.
        expect(first.get("a")).toEqual([0.1]);
    });

    it("holds at most the readings a card's line draws, dropping the oldest", () => {
        let lines = new Map<string, number[]>();
        for (let reading = 0; reading < REPLICA_READINGS + 3; reading++)
            lines = addReadings(lines, [{ replicaId: "a", cpuCores: reading }]);
        const line = lines.get("a") ?? [];
        expect(line).toHaveLength(REPLICA_READINGS);
        expect(line[0]).toBe(3);
        expect(line.at(-1)).toBe(REPLICA_READINGS + 2);
    });
});
