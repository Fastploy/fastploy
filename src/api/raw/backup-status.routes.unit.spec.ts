const session = vi.hoisted(() => ({ userId: "user", organizationId: "org" }));
const mocks = vi.hoisted(() => ({ getRows: vi.fn(), hasAccess: vi.fn(), recheck: vi.fn() }));
vi.mock("@/server/auth/user-session.service", () => ({ default: { getFromHeaders: mocks.recheck } }));
vi.mock("@/server/backups/backup-catalog.service", () => ({ default: { getRows: mocks.getRows } }));
vi.mock("@/shared/utils/role.utils", () => ({ UserGroupUtils: { sessionHasAccessToBackups: mocks.hasAccess } }));

import { backupStatusRoute } from "./backup-status.routes";
import { runRoute } from "./raw-test.utils";

const decoder = new TextDecoder();

beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    mocks.hasAccess.mockReturnValue(true);
    mocks.recheck.mockResolvedValue(session);
});
afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
});

const request = () => new Request("http://localhost/api/backup-status", { headers: { cookie: "session=1" } });

async function open() {
    const response = await runRoute(backupStatusRoute, session, { request: request() });
    if (!response.body) throw new Error("Expected a status stream");
    return { response, reader: response.body.getReader() };
}

it("sends the organization's rows at once, then only changes, with a heartbeat while nothing changes", async () => {
    mocks.getRows.mockResolvedValue([{ id: "b1", status: "RUNNING" }]);
    const { response, reader } = await open();
    expect(response.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
    expect(decoder.decode((await reader.read()).value)).toBe(
        `data: ${JSON.stringify([{ id: "b1", status: "RUNNING" }])}\n\n`,
    );
    expect(mocks.getRows).toHaveBeenCalledWith("org");

    await vi.advanceTimersByTimeAsync(1_500);
    expect(mocks.getRows).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(9_000);
    expect(decoder.decode((await reader.read()).value)).toBe(": heartbeat\n\n");

    mocks.getRows.mockResolvedValue([{ id: "b1", status: "DONE" }]);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(decoder.decode((await reader.read()).value)).toContain('"DONE"');

    await reader.cancel();
    const calls = mocks.getRows.mock.calls.length;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(mocks.getRows).toHaveBeenCalledTimes(calls);
});

it("keeps polling after a failed read, and skips a poll while one is still running", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.getRows.mockRejectedValueOnce(new Error("database down"));
    const { reader } = await open();
    expect(error).toHaveBeenCalledWith("Backup status stream failed", expect.any(Error));

    const slow = Promise.withResolvers<unknown[]>();
    mocks.getRows.mockReturnValueOnce(slow.promise);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(mocks.getRows).toHaveBeenCalledTimes(2);
    slow.resolve([{ id: "b2" }]);
    expect(decoder.decode((await reader.read()).value)).toContain('"b2"');
    await reader.cancel();
    error.mockRestore();
});

it("stays quiet about a read that fails after the client left", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const pending = Promise.withResolvers<unknown[]>();
    mocks.getRows.mockResolvedValueOnce([]).mockReturnValueOnce(pending.promise);
    const { reader } = await open();
    await reader.read();
    await vi.advanceTimersByTimeAsync(1_500);
    await reader.cancel();
    pending.reject(new Error("aborted"));
    await vi.advanceTimersByTimeAsync(0);
    expect(error).not.toHaveBeenCalled();
    error.mockRestore();
});

it("closes the stream once the viewer loses backup access", async () => {
    mocks.getRows.mockResolvedValue([]);
    const { reader } = await open();
    await reader.read();

    await vi.advanceTimersByTimeAsync(30_000);
    expect(mocks.recheck).toHaveBeenCalledWith(expect.any(Headers), { recheck: true });
    expect(mocks.recheck.mock.calls[0]?.[0].get("cookie")).toBe("session=1");

    mocks.hasAccess.mockReturnValue(false);
    await vi.advanceTimersByTimeAsync(30_000);
    // Only the heartbeats queued before the check remain; then the stream ends.
    while (!(await reader.read()).done);
    const calls = mocks.getRows.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mocks.getRows).toHaveBeenCalledTimes(calls);
    expect(vi.getTimerCount()).toBe(0);
});
