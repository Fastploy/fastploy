import { RUNTIME_GRACE_MS, restartCheck } from "./restart-check.utils";

const since = new Date("2026-12-08T03:10:00Z");
const later = (ms: number) => new Date(since.getTime() + ms);

describe("restartCheck", () => {
    it("waits for a heartbeat sent after the check began", () => {
        expect(restartCheck(null, since, later(1_000))).toEqual({ state: "RUNNING" });
        expect(restartCheck({ heartbeatAt: null, runtimeHealthy: null }, since, later(1_000))).toEqual({
            state: "RUNNING",
        });
        // The last heartbeat before the restart says nothing about the new boot.
        expect(restartCheck({ heartbeatAt: since, runtimeHealthy: true }, since, later(RUNTIME_GRACE_MS))).toEqual({
            state: "RUNNING",
        });
    });

    it("passes once the runtime answers", () => {
        expect(restartCheck({ heartbeatAt: later(5_000), runtimeHealthy: true }, since, later(6_000))).toEqual({
            state: "PASSED",
        });
    });

    it("fails as the kernel's fault once the runtime still does not answer two minutes on", () => {
        const silent = { heartbeatAt: later(5_000), runtimeHealthy: false };
        expect(restartCheck(silent, since, later(RUNTIME_GRACE_MS - 1))).toEqual({ state: "RUNNING" });
        expect(restartCheck(silent, since, later(RUNTIME_GRACE_MS))).toEqual({
            state: "FAILED",
            reason: "Fastploy's runtime does not answer on the restarted Server, so it cannot run Apps.",
        });
    });
});

describe("restartCheck with the Agent's runtime check", () => {
    const answering = { heartbeatAt: later(5_000), runtimeHealthy: true };

    it("waits for the runtime check once the runtime answers", () => {
        expect(restartCheck(answering, since, later(6_000), { checkedAt: null, error: null })).toEqual({
            state: "RUNNING",
        });
    });

    it("passes once a container dropped its privileges", () => {
        expect(restartCheck(answering, since, later(6_000), { checkedAt: later(5_500), error: null })).toEqual({
            state: "PASSED",
        });
    });

    it("fails as the kernel's fault when a container could not drop its privileges", () => {
        const probe = { checkedAt: later(5_500), error: "a container could not drop to an unprivileged user" };
        expect(restartCheck(answering, since, later(6_000), probe)).toEqual({
            state: "FAILED",
            reason: "Fastploy's runtime check failed on the restarted Server: a container could not drop to an unprivileged user",
        });
    });

    it("does not wait for the check while the runtime does not answer", () => {
        const silent = { heartbeatAt: later(5_000), runtimeHealthy: false };
        expect(restartCheck(silent, since, later(RUNTIME_GRACE_MS), { checkedAt: null, error: null })).toMatchObject({
            state: "FAILED",
        });
    });
});
