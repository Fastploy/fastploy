import type { UserSession } from "@/shared/model/sim-session.model";

const getFromHeaders = vi.hoisted(() => vi.fn());
vi.mock("../auth/user-session.service", () => ({ default: { getFromHeaders } }));

import { recheckStreamAccess, recheckTerminalAccess, recheckTerminals } from "./stream-access.utils";

const headers = new Headers({ cookie: "session=1" });
const opened = { userId: "user-1", organizationId: "organization-1" } as UserSession;

beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    getFromHeaders.mockResolvedValue(opened);
});
afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
});

it("rechecks the request's session and permissions every 30 seconds without extending the session", async () => {
    const authorize = vi.fn().mockReturnValue(true);
    const revoke = vi.fn();
    const stop = recheckStreamAccess(headers, opened, authorize, revoke);

    await vi.advanceTimersByTimeAsync(29_999);
    expect(getFromHeaders).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(getFromHeaders).toHaveBeenCalledExactlyOnceWith(headers, { recheck: true });
    expect(authorize).toHaveBeenCalledWith(opened);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(getFromHeaders).toHaveBeenCalledTimes(2);
    expect(revoke).not.toHaveBeenCalled();

    stop();
    expect(vi.getTimerCount()).toBe(0);
});

it.each([
    ["the session ended or the member left", null, true],
    ["another user signed in", { ...opened, userId: "user-2" }, true],
    ["another Organization is active", { ...opened, organizationId: "organization-2" }, true],
    ["the role lost the permission", opened, false],
])("revokes the stream once %s", async (_, session, permitted) => {
    getFromHeaders.mockResolvedValue(session);
    const revoke = vi.fn();
    recheckStreamAccess(headers, opened, () => permitted, revoke);

    await vi.advanceTimersByTimeAsync(30_000);
    expect(revoke).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
});

it("fails closed when the check itself fails", async () => {
    getFromHeaders.mockRejectedValue(new Error("database down"));
    const revoke = vi.fn();
    recheckStreamAccess(headers, opened, () => true, revoke);

    await vi.advanceTimersByTimeAsync(30_000);
    expect(revoke).toHaveBeenCalledOnce();
});

it("skips a check while the previous one runs and never revokes a stream that already stopped", async () => {
    const pending = Promise.withResolvers<UserSession | null>();
    getFromHeaders.mockReturnValue(pending.promise);
    const revoke = vi.fn();
    const stop = recheckStreamAccess(headers, opened, () => true, revoke);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(getFromHeaders).toHaveBeenCalledOnce();
    stop();
    pending.resolve(null);
    await vi.advanceTimersByTimeAsync(0);
    expect(revoke).not.toHaveBeenCalled();
});

it("logs a failed close instead of rejecting", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    getFromHeaders.mockResolvedValue(null);
    const failure = new Error("stream already closed");
    recheckStreamAccess(
        headers,
        opened,
        () => true,
        () => {
            throw failure;
        },
    );

    await vi.advanceTimersByTimeAsync(30_000);
    expect(error).toHaveBeenCalledWith("Closing a stream after its viewer lost access failed:", failure);
    error.mockRestore();
});

describe("an open terminal's access", () => {
    it("is checked every 5 seconds, and revoked when the permission is gone", async () => {
        const authorize = vi.fn().mockResolvedValue(true);
        const revoke = vi.fn();
        recheckTerminalAccess(headers, opened, authorize, revoke);
        await vi.advanceTimersByTimeAsync(10_000);
        expect(getFromHeaders).toHaveBeenCalledTimes(2);
        authorize.mockRejectedValue(new Error("Forbidden"));
        await vi.advanceTimersByTimeAsync(5_000);
        expect(revoke).toHaveBeenCalledOnce();
        expect(vi.getTimerCount()).toBe(0);
    });

    it("is checked at once on a change to its Organization, and everyone's when the Organization is unknown", async () => {
        const revoke = vi.fn();
        const stops = ["organization-1", "organization-2"].map((organizationId) =>
            recheckTerminalAccess(headers, { ...opened, organizationId }, () => true, revoke),
        );
        recheckTerminals("organization-1");
        await vi.advanceTimersByTimeAsync(0);
        expect(getFromHeaders).toHaveBeenCalledTimes(1);
        recheckTerminals();
        expect(getFromHeaders).toHaveBeenCalledTimes(3);
        for (const stop of stops) stop();
        recheckTerminals();
        expect(getFromHeaders).toHaveBeenCalledTimes(3);
        await vi.advanceTimersByTimeAsync(0);
        expect(revoke).not.toHaveBeenCalled();
    });

    it("is read again when the Organization changed during a check", async () => {
        const pending = Promise.withResolvers<UserSession | null>();
        getFromHeaders.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(null);
        const revoke = vi.fn();
        recheckTerminalAccess(headers, opened, () => true, revoke);
        recheckTerminals("organization-1");
        recheckTerminals("organization-1");
        expect(getFromHeaders).toHaveBeenCalledTimes(1);
        pending.resolve(opened);
        await vi.advanceTimersByTimeAsync(0);
        expect(getFromHeaders).toHaveBeenCalledTimes(2);
        expect(revoke).toHaveBeenCalledOnce();
    });

    it("is revoked when a check gets no answer", async () => {
        getFromHeaders.mockReturnValue(new Promise(() => undefined));
        const revoke = vi.fn();
        recheckTerminalAccess(headers, opened, () => true, revoke);
        await vi.advanceTimersByTimeAsync(9_999);
        expect(revoke).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(revoke).toHaveBeenCalledOnce();
        expect(vi.getTimerCount()).toBe(0);
    });
});
