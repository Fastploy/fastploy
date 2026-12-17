import { describeSignIn, shortFingerprint, signInKey, signInMethod } from "./server-access.utils";

it("describes each way of signing in", () => {
    const signIn = { account: "root", source: "203.0.113.4", identity: "" };
    expect(describeSignIn({ ...signIn, method: "SSH_KEY" })).toBe("root from 203.0.113.4 by SSH key");
    expect(describeSignIn({ ...signIn, method: "SSH_PASSWORD" })).toBe("root from 203.0.113.4 by password");
    expect(describeSignIn({ ...signIn, method: "REMOTE" })).toBe("root from 203.0.113.4 by a remote sign-in");
    expect(describeSignIn({ ...signIn, source: "", method: "CONSOLE" })).toBe("root at the console");
    expect(
        describeSignIn({
            account: "root",
            source: "fd7a:115c:a1e0::1",
            method: "TAILSCALE_SSH",
            identity: "alice@example.com",
        }),
    ).toBe("root from fd7a:115c:a1e0::1 by Tailscale SSH as alice@example.com");
    expect(describeSignIn({ ...signIn, source: "", method: "SSH_OTHER" })).toBe("root by SSH");
});

it("keys a sign-in by its second, account and source, not by how it was found", () => {
    const at = new Date("2026-10-23T09:00:00.900Z");
    expect(signInKey("node-1", { at, account: "root", source: "203.0.113.4" })).toBe(
        `sign-in:node-1:${Math.floor(at.getTime() / 1000)}:root:203.0.113.4`,
    );
    expect(
        signInKey("node-1", { at: new Date("2026-10-23T09:00:00.100Z"), account: "root", source: "203.0.113.4" }),
    ).toBe(signInKey("node-1", { at, account: "root", source: "203.0.113.4" }));
});

it("shortens a SHA256 fingerprint and leaves anything short alone", () => {
    expect(shortFingerprint("SHA256:+DiY3wvvV6TuJJhbpZisF/zLDA0zPMSvHdkr4UvCOqU")).toBe("SHA256:+DiY3wvv…vCOqU");
    expect(shortFingerprint("SHA256:short")).toBe("SHA256:short");
});

it("says how someone signed in, without who or from where", () => {
    expect(signInMethod({ method: "SSH_KEY", identity: "maya@laptop" })).toBe("SSH key as maya@laptop");
    expect(signInMethod({ method: "SSH_PASSWORD", identity: "" })).toBe("Password");
    expect(signInMethod({ method: "CONSOLE", identity: "" })).toBe("The console");
});
