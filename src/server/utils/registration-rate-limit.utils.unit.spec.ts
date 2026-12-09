const mocks = vi.hoisted(() => ({ take: vi.fn() }));
vi.mock("./rate-limit-bucket.utils", async (importOriginal) => ({
    ...(await importOriginal()),
    takeSharedBucket: mocks.take,
}));

import { TooManyRequestsException } from "@/shared/model/service.exception.model";
import { assertRegistrationRateLimit } from "./registration-rate-limit.utils";

const requestFor = (headers: Record<string, string>) => ({ headers: new Headers(headers) });
const bucket = (count: number) => ({ count, resetAt: new Date(Date.now() + 42_000) });

describe("registration-rate-limit.utils", () => {
    beforeEach(() => mocks.take.mockReset());

    it("counts a client by the address Cloudflare or the proxy names, per scope, in one-minute windows", async () => {
        mocks.take.mockResolvedValue(bucket(1));
        await assertRegistrationRateLimit(
            requestFor({ "cf-connecting-ip": "203.0.113.10", "x-real-ip": "10.0.0.1" }),
            "webhook:1",
        );
        await assertRegistrationRateLimit(requestFor({ "x-real-ip": " 203.0.113.11 " }));
        await assertRegistrationRateLimit(requestFor({}), "cli-device-token", 30);
        expect(mocks.take.mock.calls).toEqual([
            ["webhook:1:203.0.113.10", 60],
            ["registration:203.0.113.11", 60],
            ["cli-device-token:unknown", 60],
        ]);
    });

    it("allows five registrations a minute, ten calls of other scopes, or the scope's own limit", async () => {
        const refused = (count: number, scope?: string, max?: number) => {
            mocks.take.mockResolvedValueOnce(bucket(count));
            return assertRegistrationRateLimit(requestFor({}), scope, max).then(
                () => false,
                (error: unknown) => error instanceof TooManyRequestsException,
            );
        };
        expect([await refused(5), await refused(6)]).toEqual([false, true]);
        expect([await refused(10, "agent-enroll"), await refused(11, "agent-enroll")]).toEqual([false, true]);
        expect([await refused(30, "cli-device-token", 30), await refused(31, "cli-device-token", 30)]).toEqual([
            false,
            true,
        ]);
    });

    it("says in seconds when the client may try again", async () => {
        mocks.take.mockResolvedValue(bucket(6));
        const refused = await assertRegistrationRateLimit(requestFor({})).catch((error: unknown) => error);
        expect(refused).toMatchObject({ retryAfterSeconds: 42 });
    });

    it("trusts only cf-connecting-ip in production, where any client could send x-real-ip", async () => {
        vi.stubEnv("NODE_ENV", "production");
        const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
        onTestFinished(() => {
            vi.unstubAllEnvs();
            log.mockRestore();
        });
        mocks.take.mockResolvedValue(bucket(1));
        await assertRegistrationRateLimit(requestFor({ "x-real-ip": "203.0.113.12" }));
        await assertRegistrationRateLimit(requestFor({ "cf-connecting-ip": "203.0.113.13", "x-real-ip": "10.0.0.1" }));
        expect(mocks.take.mock.calls.map(([key]) => key)).toEqual([
            "registration:unknown",
            "registration:203.0.113.13",
        ]);
        expect(log).toHaveBeenCalledWith(expect.stringContaining("without cf-connecting-ip"));
    });
});
