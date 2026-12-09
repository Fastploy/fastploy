import { withDeadline } from "./deadline.utils";

describe("withDeadline", () => {
    afterEach(() => vi.useRealTimers());

    it("rejects once the deadline passes while the work never settles", async () => {
        vi.useFakeTimers();
        const result = withDeadline(new Promise(() => undefined), 1_000, "Too slow.");
        const assertion = expect(result).rejects.toThrow("Too slow.");

        await vi.advanceTimersByTimeAsync(1_000);

        await assertion;
    });

    it("settles like the work when it finishes in time, and clears its timer", async () => {
        vi.useFakeTimers();
        await expect(withDeadline(Promise.resolve("done"), 1_000, "Too slow.")).resolves.toBe("done");
        await expect(withDeadline(Promise.reject(new Error("failed")), 1_000, "Too slow.")).rejects.toThrow("failed");
        expect(vi.getTimerCount()).toBe(0);
    });
});
