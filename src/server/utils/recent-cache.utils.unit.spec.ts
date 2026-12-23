import { RecentCache } from "./recent-cache.utils";

describe("RecentCache", () => {
    it("lets go of the value used least recently once it is full", () => {
        const cache = new RecentCache<number>(2);
        cache.set("a", 1);
        cache.set("b", 2);
        expect(cache.get("a")).toBe(1);
        cache.set("c", 3);
        expect(["a", "b", "c"].map((key) => cache.get(key))).toEqual([1, undefined, 3]);
    });
});
