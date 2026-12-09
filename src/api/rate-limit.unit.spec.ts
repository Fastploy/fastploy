const mocks = vi.hoisted(() => ({ bucket: vi.fn() }));
vi.mock("@/server/utils/rate-limit-bucket.utils", async (importOriginal) => ({
    ...(await importOriginal()),
    takeSharedBucket: mocks.bucket,
}));

import * as z from "zod";
import type { RequesterIdentity } from "@/server/utils/shared-authorization.utils";
import { defineContract } from "@/shared/api/contract";
import { v1Contracts } from "@/shared/contracts/v1";
import { identityRateLimit, publicRateLimit, resetLocalBuckets } from "./rate-limit";

const NOW = new Date("2026-11-24T12:00:00.000Z").getTime();
const user = { userId: "user-1", email: "a@example.com", organizationId: "org-1", organizationRole: "owner" };
const key = (keyId: string): RequesterIdentity => ({
    type: "apiKey",
    keyId,
    session: user,
    scope: { role: "FULL", projectIds: [], environmentIds: [] },
});
const session: RequesterIdentity = { type: "session", session: user };
const request = (headers: Record<string, string> = {}) => new Request("https://app.fastploy.test/x", { headers });
const read = (contract: Parameters<typeof identityRateLimit>[1], identity: RequesterIdentity) =>
    identityRateLimit(request(), contract, {}, identity);

beforeEach(() => {
    resetLocalBuckets();
    vi.useFakeTimers({ toFake: ["Date"], now: NOW });
});
afterEach(() => vi.useRealTimers());

describe("identityRateLimit", () => {
    it("answers 429 with Retry-After once a route's 120 a minute are used up, and again after the window", async () => {
        for (let call = 0; call < 120; call += 1) expect(read(v1Contracts.listProjects, session)).toBeUndefined();
        vi.advanceTimersByTime(20_000);
        const limited = read(v1Contracts.listProjects, session);
        expect(limited?.status).toBe(429);
        expect(limited?.headers.get("retry-after")).toBe("40");
        vi.advanceTimersByTime(40_000);
        expect(read(v1Contracts.listProjects, session)).toBeUndefined();
    });

    it("holds an identity to a ceiling across every route, so many routes cannot add up without end", () => {
        const routes = Object.values(v1Contracts).filter(({ method }) => method === "GET");
        let refused: Response | undefined;
        for (let call = 0; call < 1_300 && !refused; call += 1) {
            refused = read(routes[call % routes.length] ?? v1Contracts.listProjects, session);
            if (refused) expect(call).toBe(1_200);
        }
        expect(refused?.status).toBe(429);
        expect(Number(refused?.headers.get("retry-after"))).toBeGreaterThan(0);
    });

    it("counts each REST API key on its own, not its user's", () => {
        for (let call = 0; call < 120; call += 1) read(v1Contracts.listProjects, key("key-1"));
        expect(read(v1Contracts.listProjects, key("key-1"))?.status).toBe(429);
        expect(read(v1Contracts.listProjects, key("key-2"))).toBeUndefined();
        expect(read(v1Contracts.listProjects, session)).toBeUndefined();
    });

    it("lets six `deploy --wait` and `run`, `logs -f` or backup waits poll at once with one key for ten minutes", () => {
        const polls = [
            { contract: v1Contracts.getStackDeployment, everyMs: 3_000 },
            { contract: v1Contracts.listStackDeployments, everyMs: 3_000 },
            { contract: v1Contracts.getDeployment, everyMs: 3_000 },
            { contract: v1Contracts.getRun, everyMs: 2_000 },
            { contract: v1Contracts.getAppLogs, everyMs: 2_000 },
            { contract: v1Contracts.getBackup, everyMs: 3_000 },
            { contract: v1Contracts.getRestore, everyMs: 3_000 },
            { contract: v1Contracts.getVariableRequest, everyMs: 5_000 },
        ];
        for (const { contract, everyMs } of polls) {
            resetLocalBuckets();
            vi.setSystemTime(NOW);
            for (let elapsed = 0; elapsed < 10 * 60_000; elapsed += everyMs) {
                vi.setSystemTime(NOW + elapsed);
                for (let poller = 0; poller < 6; poller += 1)
                    expect(read(contract, key("ci-key")), `${contract.method} ${contract.path}`).toBeUndefined();
            }
        }
    });
});

describe("publicRateLimit", () => {
    const join = defineContract({
        surface: "v1",
        method: "POST",
        path: "/hooks/:hookId",
        summary: "A webhook anyone may call",
        params: z.object({ hookId: z.string().uuid() }),
        response: z.object({}),
        access: { kind: "public" },
        rateLimit: { key: "ip+param", param: "hookId", max: 5, windowSeconds: 60 },
    });
    const hookId = "6f9c1d8e-2b3a-4c5d-8e9f-0a1b2c3d4e5f";

    it("answers 429 with the PostgreSQL bucket's Retry-After", async () => {
        mocks.bucket.mockResolvedValue({ count: 6, resetAt: new Date(NOW + 12_500) });
        const limited = await publicRateLimit(request({ "x-real-ip": "203.0.113.5" }), join, { hookId });
        expect(limited?.status).toBe(429);
        expect(limited?.headers.get("retry-after")).toBe("13");
        expect(mocks.bucket).toHaveBeenCalledWith(`POST v1/hooks/:hookId:203.0.113.5:${hookId}`, 60);
    });

    it("counts a path parameter its contract would refuse under one key, so made-up values add no buckets", async () => {
        mocks.bucket.mockResolvedValue({ count: 1, resetAt: new Date(NOW + 60_000) });
        await publicRateLimit(request({ "x-real-ip": "203.0.113.5" }), join, { hookId: "not-a-uuid" });
        await publicRateLimit(request({ "x-real-ip": "203.0.113.5" }), join, { hookId: "another-one" });
        expect(mocks.bucket.mock.calls.map(([bucket]) => bucket)).toEqual([
            "POST v1/hooks/:hookId:203.0.113.5:invalid",
            "POST v1/hooks/:hookId:203.0.113.5:invalid",
        ]);
    });

    it("keys an IPv6 client by its /64, which one subscriber usually holds whole", async () => {
        mocks.bucket.mockResolvedValue({ count: 1, resetAt: new Date(NOW + 60_000) });
        await publicRateLimit(request({ "x-real-ip": "2001:db8:1:2:aaaa::1" }), join, { hookId });
        await publicRateLimit(request({ "x-real-ip": "2001:0db8:0001:0002:ffff:1:2:3" }), join, { hookId });
        const [first, second] = mocks.bucket.mock.calls.map(([bucket]) => bucket);
        expect(first).toBe(`POST v1/hooks/:hookId:2001:db8:1:2::/64:${hookId}`);
        expect(second).toBe(first);
    });
});
