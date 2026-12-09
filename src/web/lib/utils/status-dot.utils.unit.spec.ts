import { statusDotClass } from "./status-dot.utils";

describe("statusDotClass", () => {
    it("colours a dot by the generic tone and pulses while work is in flight", () => {
        expect(statusDotClass("DEPLOYED")).toBe("bg-success");
        expect(statusDotClass("ERROR")).toBe("bg-danger");
        expect(statusDotClass("BUILDING")).toBe("bg-info animate-pulse");
        expect(statusDotClass(undefined)).toBe("bg-muted-foreground");
    });
});
