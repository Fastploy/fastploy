import { isAtLeast, isOlder, needsBinaryUpdate } from "./agent-version.utils";

describe("binary updates", () => {
    it.each([
        ["0.1.0", "0.2.0", true],
        ["0.1.9", "1.4.0", true],
        ["v1.7.0", "v1.8.0", true],
        ["0.2.0", "0.2.0", false],
        ["0.3.0", "0.2.0", false],
    ])("updates %s to %s: %s, skipping minor releases but never downgrading", (current, target, expected) => {
        expect(needsBinaryUpdate("Server Agent", current, target)).toBe(expected);
        expect(isOlder(current, target)).toBe(expected);
    });

    it.each([null, "dev", "0.2.0-rc.1"])("refuses to compare an unknown version %s", (current) => {
        expect(() => needsBinaryUpdate("Server Agent", current, "0.2.0")).toThrow(
            "Server Agent version cannot be verified.",
        );
        expect(isOlder(current, "0.2.0")).toBe(false);
    });

    it.each([
        ["0.7.0", "0.7.0", true],
        ["0.7.1", "0.7.0", true],
        ["0.6.9", "0.7.0", false],
        [undefined, "0.7.0", false],
        ["0.7.0", "garbage", false],
    ])("compares %s with %s", (current, target, expected) => {
        expect(isAtLeast(current, target)).toBe(expected);
    });
});
