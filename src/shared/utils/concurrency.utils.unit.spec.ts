import { describe, expect, it } from "vitest";
import { mapConcurrent } from "./concurrency.utils";

const tick = () => new Promise((resolve) => setTimeout(resolve, 1));

describe("mapConcurrent", () => {
    it("keeps input order and never runs more than the limit at once", async () => {
        let running = 0;
        let peak = 0;
        const results = await mapConcurrent([5, 1, 4, 2, 3], 2, async (value, index) => {
            running++;
            peak = Math.max(peak, running);
            await new Promise((resolve) => setTimeout(resolve, value));
            running--;
            return `${index}:${value}`;
        });
        expect(results).toEqual(["0:5", "1:1", "2:4", "3:2", "4:3"]);
        expect(peak).toBe(2);
    });

    it("returns an empty list without calling the task", async () => {
        expect(await mapConcurrent([], 3, async () => 1)).toEqual([]);
    });

    it("runs one at a time when the limit is below one", async () => {
        const order: string[] = [];
        await mapConcurrent(["a", "b"], 0, async (value) => {
            order.push(`start ${value}`);
            await tick();
            order.push(`end ${value}`);
        });
        expect(order).toEqual(["start a", "end a", "start b", "end b"]);
    });

    it("starts no new task after a failure and rejects with the first error", async () => {
        const started: number[] = [];
        const run = mapConcurrent([1, 2, 3, 4], 2, async (value) => {
            started.push(value);
            await tick();
            if (value === 1) throw new Error("first failed");
            if (value === 2) throw new Error("second failed");
            return value;
        });
        await expect(run).rejects.toThrow("first failed");
        expect(started).toEqual([1, 2]);
    });
});
