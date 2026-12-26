import * as fc from "fast-check";
import { safeAuthCallback, verifiedSignInPath } from "./auth-redirect.utils";

describe("verifiedSignInPath", () => {
    it("lands on sign-in, keeping a local callback to go on to", () => {
        expect(verifiedSignInPath("/accept-invitation?id=inv-1")).toBe(
            "/auth?verified=1&callbackURL=%2Faccept-invitation%3Fid%3Dinv-1",
        );
    });

    it.each([undefined, "/", "https://evil.test"])("drops a callback of %j that leads nowhere else", (value) => {
        expect(verifiedSignInPath(value)).toBe("/auth?verified=1");
    });
});

it.each(["//evil.test", "/\\evil.test", "/\t/evil.test", "/\n/evil.test", "https://evil.test", null, ["/safe"]])(
    "rejects unsafe callback %j",
    (value) => {
        expect(safeAuthCallback(value)).toBe("/");
    },
);
it.each(["/projects", "/p-1/e-1/a-1/logs?logs=d-1#tail", "/auth?callbackURL=%2Fprojects"])(
    "preserves local callback %s",
    (value) => {
        expect(safeAuthCallback(value)).toBe(value);
    },
);

it.each(["/foo/..//attacker.test", "/%2e//attacker.test", "/foo/%2e%2e//attacker.test"])(
    "rejects normalized protocol-relative callback %s",
    (value) => {
        const result = safeAuthCallback(value);
        expect(result).toBe("/");
        expect(new URL(result, "https://fastploy.invalid").origin).toBe("https://fastploy.invalid");
    },
);

describe("properties", () => {
    /** Callbacks an attacker might try: paths built from separators, dots, encodings and hosts. */
    const tricky = fc
        .array(fc.constantFrom("/", "\\", ".", "..", "%2e", "%2f", "%5c", "@", ":", "evil.test", "?", "#", "\t", " "), {
            maxLength: 10,
        })
        .map((parts) => parts.join(""));
    const callback = fc.oneof(tricky, fc.string(), fc.webUrl(), fc.webPath(), fc.anything());

    it("always returns a path on Fastploy's own origin, whatever it is given", async () => {
        await fc.assert(
            fc.property(callback, fc.webUrl(), (value, base) => {
                const result = safeAuthCallback(value);
                expect(result.startsWith("/")).toBe(true);
                expect(result.startsWith("//")).toBe(false);
                expect(result).not.toMatch(/[\\\s]/);
                // Resolved against any origin, the redirect stays on it.
                expect(new URL(result, base).origin).toBe(new URL(base).origin);
            }),
        );
    });

    it("returns a safe callback unchanged when checked again", async () => {
        await fc.assert(
            fc.property(callback, (value) => {
                const result = safeAuthCallback(value);
                expect(safeAuthCallback(result)).toBe(result);
            }),
        );
    });
});
