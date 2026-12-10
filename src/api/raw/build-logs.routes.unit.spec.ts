const session = vi.hoisted(() => ({ userId: "user-a", organizationId: "org-a" }));
const mocks = vi.hoisted(() => ({
    ownerAppId: vi.fn(),
    prunedApp: vi.fn(),
    logsStream: vi.fn(),
    authorize: vi.fn(),
    recheck: vi.fn(),
    canRead: vi.fn(),
}));
vi.mock("@/server/utils/shared-authorization.utils", () => ({ ensureReadApp: mocks.authorize }));
vi.mock("@/server/auth/user-session.service", () => ({ default: { getFromHeaders: mocks.recheck } }));
vi.mock("@/shared/utils/role.utils", () => ({ UserGroupUtils: { sessionHasReadAccessForApp: mocks.canRead } }));
vi.mock("@/server/deployments/deployment-logs.service", () => ({
    default: {
        getOwnerAppId: mocks.ownerAppId,
        appOfPrunedLog: mocks.prunedApp,
        getLogsStream: mocks.logsStream,
    },
}));

import { buildLogsRoute } from "./build-logs.routes";
import { runRoute } from "./raw-test.utils";

const deploymentId = "0b8e8f4c-1f1a-4d4e-9a52-7f6c1d2b3a4e";
const POST = (body: { deploymentId: string; offset?: number } = { deploymentId }) =>
    runRoute(buildLogsRoute, session, {
        request: new Request("http://localhost/api/build-logs", { method: "POST" }),
        body: { offset: 0, ...body },
    });

beforeEach(() => {
    vi.resetAllMocks();
    mocks.ownerAppId.mockResolvedValue("app-a");
    mocks.authorize.mockResolvedValue(session);
    mocks.recheck.mockResolvedValue(session);
    mocks.canRead.mockReturnValue(true);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
});

it("streams build log chunks after read authorization and stops listening on disconnect", async () => {
    const close = vi.fn();
    mocks.logsStream.mockImplementation(async (_id: string, onChunk: (chunk: string, offset: number) => void) => {
        onChunk("step 1\n", 7);
        return close;
    });

    const response = await POST();
    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    const decoder = new TextDecoder();

    expect(mocks.authorize).toHaveBeenCalledWith({ type: "session", session }, "app-a");
    expect(decoder.decode((await reader.read()).value)).toBe(": connected\n\n");
    expect(decoder.decode((await reader.read()).value)).toBe(
        `data: ${JSON.stringify({ text: "step 1\n", offset: 7 })}\n\n`,
    );
    await reader.cancel();
    expect(close).toHaveBeenCalledOnce();
});

it("says a log retention deleted is no longer kept, to whoever may read its App", async () => {
    mocks.ownerAppId.mockResolvedValue(null);
    mocks.prunedApp.mockResolvedValue("app-a");

    const response = await POST();

    expect(mocks.prunedApp).toHaveBeenCalledWith(deploymentId);
    expect(mocks.authorize).toHaveBeenCalledWith({ type: "session", session }, "app-a");
    expect(response.status).toBe(400);
    expect((await response.json()).detail).toBe("This Deployment's log is no longer kept.");
    expect(mocks.logsStream).not.toHaveBeenCalled();
});

it("refuses a log that does not exist without saying whose it was", async () => {
    mocks.ownerAppId.mockResolvedValue(null);
    mocks.prunedApp.mockResolvedValue(undefined);

    const response = await POST();

    expect(mocks.authorize).not.toHaveBeenCalled();
    expect((await response.json()).detail).toBe("Deployment log not found.");
});

it("logs a failed log source and errors the stream instead of leaving an unhandled rejection", async () => {
    const failure = new Error("pod gone");
    mocks.logsStream.mockRejectedValue(failure);
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const response = await POST();
    const reader = (response.body as ReadableStream<Uint8Array>).getReader();

    const drain = async () => {
        while (!(await reader.read()).done);
    };
    await expect(drain()).rejects.toBe(failure);
    expect(consoleError).toHaveBeenCalledWith(
        `[BuildLogs] Build log stream failed for deployment ${deploymentId}`,
        failure,
    );
});

it("closes a subscription registered after the browser has already disconnected", async () => {
    const subscription = Promise.withResolvers<() => void>();
    mocks.logsStream.mockReturnValue(subscription.promise);
    const response = await POST();
    await response.body?.cancel();
    const close = vi.fn();
    subscription.resolve(close);
    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
});

it("keeps quiet build logs alive with SSE comments and passes the resume offset", async () => {
    vi.useFakeTimers();
    const close = vi.fn();
    mocks.logsStream.mockResolvedValue(close);
    try {
        const response = await POST({ deploymentId, offset: 12 });
        const reader = response.body?.getReader();
        await reader?.read();
        expect(mocks.logsStream).toHaveBeenCalledWith(deploymentId, expect.any(Function), 12);
        await vi.advanceTimersByTimeAsync(15_000);
        expect(new TextDecoder().decode((await reader?.read())?.value)).toBe(": heartbeat\n\n");
        await reader?.cancel();
        expect(vi.getTimerCount()).toBe(0);
    } finally {
        vi.useRealTimers();
    }
});

it("closes the log stream once the viewer can no longer read the App", async () => {
    vi.useFakeTimers();
    const close = vi.fn();
    mocks.logsStream.mockResolvedValue(close);
    try {
        const response = await POST();
        const reader = (response.body as ReadableStream<Uint8Array>).getReader();
        await reader.read();
        await vi.advanceTimersByTimeAsync(30_000);
        expect(mocks.canRead).toHaveBeenCalledWith(session, "app-a");
        expect(close).not.toHaveBeenCalled();

        mocks.canRead.mockReturnValue(false);
        await vi.advanceTimersByTimeAsync(30_000);
        while (!(await reader.read()).done);
        expect(close).toHaveBeenCalledOnce();
        expect(vi.getTimerCount()).toBe(0);
    } finally {
        vi.useRealTimers();
    }
});
