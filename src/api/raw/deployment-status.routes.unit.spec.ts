import type { LiveStatusEvent } from "@/server/deployments/live-status-events.utils";
import type { AppLiveStatusModel } from "@/shared/model/app-live-status.model";

const session = vi.hoisted(() => ({ userId: "user", organizationId: "org" }));
const mocks = vi.hoisted(() => ({
    recheck: vi.fn(),
    canRead: vi.fn(),
    statusOf: vi.fn(),
    subscribe: vi.fn(),
    unsubscribe: vi.fn(),
    lookup: vi.fn(),
    liveReplicas: vi.fn(),
}));
vi.mock("@/server/auth/user-session.service", () => ({ default: { getFromHeaders: mocks.recheck } }));
vi.mock("@/shared/utils/role.utils", () => ({ UserGroupUtils: { sessionHasReadAccessForApp: mocks.canRead } }));
vi.mock("@/server/deployments/deployment-live-status.service", () => ({
    default: { getAppLookupForSession: mocks.lookup, statusOf: mocks.statusOf },
}));
vi.mock("@/server/deployments/live-status-events.utils", () => ({
    liveStatusEvents: { subscribe: mocks.subscribe },
}));
// A live page never asks a Compute.
vi.mock("@/server/runtime/runtime-client", () => ({ default: { liveReplicas: mocks.liveReplicas } }));

import { deploymentStatusRoute } from "./deployment-status.routes";
import { runRoute } from "./raw-test.utils";

const GET = () =>
    runRoute(deploymentStatusRoute, session, { request: new Request("http://localhost/api/deployment-status") });

const info = (computeId = "compute") => ({ computeId, environmentId: "environment" });
const status = (appId: string, deploymentStatus: AppLiveStatusModel["deploymentStatus"], readyReplicas = 1) =>
    ({ appId, deploymentStatus, readyReplicas, hasDeployment: true }) as AppLiveStatusModel;

async function open() {
    const response = await GET();
    if (!response.body) throw new Error("Expected a status stream");
    const reader = response.body.getReader();
    const sent: unknown[] = [];
    const decoder = new TextDecoder();
    let pending = "";
    const pump = (async () => {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) return;
            pending += decoder.decode(value);
            const messages = pending.split("\n\n");
            pending = messages.pop() ?? "";
            for (const message of messages)
                if (message.startsWith("data: ")) sent.push(JSON.parse(message.slice("data: ".length)));
        }
    })();
    await vi.waitFor(() => expect(mocks.subscribe).toHaveBeenCalledOnce());
    const handle: (event: LiveStatusEvent) => Promise<void> = mocks.subscribe.mock.calls[0]?.[0];
    const reconnected: () => void = mocks.subscribe.mock.calls[0]?.[1];
    return { sent, pump, handle, reconnected, cancel: () => reader.cancel() };
}

describe("the live status stream", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.useFakeTimers();
        mocks.subscribe.mockReturnValue(mocks.unsubscribe);
        mocks.recheck.mockResolvedValue(session);
        mocks.canRead.mockReturnValue(true);
        mocks.lookup.mockResolvedValue(new Map());
        mocks.statusOf.mockResolvedValue([]);
    });
    afterEach(() => {
        expect(mocks.liveReplicas).not.toHaveBeenCalled();
        vi.clearAllTimers();
        vi.useRealTimers();
    });

    it("sends a snapshot of every App the viewer may read, read from PostgreSQL", async () => {
        mocks.lookup.mockResolvedValue(
            new Map([
                ["a", info()],
                ["b", info()],
            ]),
        );
        mocks.statusOf.mockResolvedValue([status("a", "DEPLOYED"), status("b", "SHUTDOWN")]);
        const { cancel, sent } = await open();

        await vi.waitFor(() => expect(sent).toHaveLength(1));
        expect(mocks.statusOf).toHaveBeenCalledWith(["a", "b"]);
        expect(sent[0]).toEqual([status("a", "DEPLOYED"), status("b", "SHUTDOWN")]);
        await cancel();
    });

    it("reads an App again on its event and sends its status only when it changed", async () => {
        mocks.lookup.mockResolvedValue(new Map([["a", info()]]));
        mocks.statusOf.mockResolvedValueOnce([status("a", "DEPLOYING", 0)]);
        const { cancel, sent, handle } = await open();
        await vi.waitFor(() => expect(sent).toHaveLength(1));

        mocks.statusOf.mockResolvedValueOnce([status("a", "DEPLOYING", 0)]);
        await handle({ appId: "a" });
        mocks.statusOf.mockResolvedValueOnce([status("a", "DEPLOYED")]);
        await handle({ appId: "a" });

        await vi.waitFor(() => expect(sent).toHaveLength(2));
        expect(mocks.statusOf).toHaveBeenLastCalledWith(["a"]);
        expect(sent[1]).toEqual(status("a", "DEPLOYED"));
        await cancel();
    });

    it("reads one event at a time, so a slow earlier read never sends its status after a later one", async () => {
        mocks.lookup.mockResolvedValue(new Map([["a", info()]]));
        mocks.statusOf.mockResolvedValueOnce([status("a", "DEPLOYING", 0)]);
        const { cancel, sent, handle } = await open();
        await vi.waitFor(() => expect(sent).toHaveLength(1));

        const slow = Promise.withResolvers<AppLiveStatusModel[]>();
        mocks.statusOf.mockReturnValueOnce(slow.promise).mockResolvedValueOnce([status("a", "ERROR", 0)]);
        const earlier = handle({ appId: "a" });
        const later = handle({ appId: "a" });
        await vi.advanceTimersByTimeAsync(0);
        expect(mocks.statusOf).toHaveBeenCalledTimes(2);
        slow.resolve([status("a", "DEPLOYING", 1)]);
        await Promise.all([earlier, later]);

        await vi.waitFor(() => expect(sent).toHaveLength(3));
        expect(sent.slice(1)).toEqual([status("a", "DEPLOYING", 1), status("a", "ERROR", 0)]);
        await cancel();
    });

    it("reads the Apps that changed during a read together in one read after it", async () => {
        mocks.lookup.mockResolvedValue(
            new Map([
                ["a", info()],
                ["b", info()],
            ]),
        );
        mocks.statusOf.mockResolvedValueOnce([status("a", "DEPLOYING", 0), status("b", "DEPLOYING", 0)]);
        const { cancel, sent, handle } = await open();
        await vi.waitFor(() => expect(sent).toHaveLength(1));

        const slow = Promise.withResolvers<AppLiveStatusModel[]>();
        mocks.statusOf
            .mockReturnValueOnce(slow.promise)
            .mockResolvedValueOnce([status("a", "ERROR", 0), status("b", "DEPLOYED")]);
        const reads = [handle({ appId: "a" }), handle({ appId: "a" }), handle({ appId: "b" }), handle({ appId: "a" })];
        await vi.advanceTimersByTimeAsync(0);
        slow.resolve([status("a", "DEPLOYING", 1)]);
        await Promise.all(reads);

        expect(mocks.statusOf).toHaveBeenCalledTimes(3);
        expect(mocks.statusOf).toHaveBeenNthCalledWith(2, ["a"]);
        expect(mocks.statusOf).toHaveBeenLastCalledWith(["a", "b"]);
        await vi.waitFor(() => expect(sent).toHaveLength(4));
        expect(sent.slice(1)).toEqual([status("a", "DEPLOYING", 1), status("a", "ERROR", 0), status("b", "DEPLOYED")]);
        await cancel();
    });

    it("reads an App that changed in the same moment the read before it settled", async () => {
        mocks.lookup.mockResolvedValue(
            new Map([
                ["a", info()],
                ["b", info()],
            ]),
        );
        mocks.statusOf.mockResolvedValueOnce([status("a", "DEPLOYING", 0), status("b", "DEPLOYING", 0)]);
        const { cancel, sent, handle } = await open();
        await vi.waitFor(() => expect(sent).toHaveLength(1));

        const slow = Promise.withResolvers<AppLiveStatusModel[]>();
        mocks.statusOf.mockReturnValueOnce(slow.promise).mockResolvedValueOnce([status("b", "ERROR", 0)]);
        const first = handle({ appId: "a" });
        await vi.advanceTimersByTimeAsync(0);
        slow.resolve([status("a", "DEPLOYED")]);
        const second = handle({ appId: "b" });
        await Promise.all([first, second]);

        await vi.waitFor(() => expect(mocks.statusOf).toHaveBeenLastCalledWith(["b"]));
        await vi.waitFor(() => expect(sent).toHaveLength(3));
        expect(sent.slice(1)).toEqual([status("a", "DEPLOYED"), status("b", "ERROR", 0)]);
        await cancel();
    });

    it("reads every App on a Compute again when the Compute's status changes", async () => {
        mocks.lookup.mockResolvedValue(
            new Map([
                ["a", info("one")],
                ["b", info("two")],
                ["c", info("one")],
            ]),
        );
        const { cancel, handle } = await open();
        await vi.waitFor(() => expect(mocks.statusOf).toHaveBeenCalledOnce());

        mocks.statusOf.mockResolvedValueOnce([status("a", "UNKNOWN"), status("c", "UNKNOWN")]);
        await handle({ computeId: "one" });

        expect(mocks.statusOf).toHaveBeenLastCalledWith(["a", "c"]);
        await handle({ computeId: "elsewhere" });
        expect(mocks.statusOf).toHaveBeenCalledTimes(2);
        await cancel();
    });

    it("lets a new App the viewer may read join, and ignores one they may not", async () => {
        mocks.lookup.mockResolvedValueOnce(new Map()).mockResolvedValueOnce(new Map([["new", info()]]));
        const { cancel, sent, handle } = await open();
        await vi.waitFor(() => expect(sent).toHaveLength(1));

        mocks.statusOf.mockResolvedValueOnce([status("new", "PENDING")]);
        await handle({ appId: "new" });
        expect(mocks.lookup).toHaveBeenCalledTimes(2);
        await vi.waitFor(() => expect(sent).toContainEqual(status("new", "PENDING")));

        mocks.lookup.mockResolvedValueOnce(new Map([["new", info()]]));
        await handle({ appId: "hidden" });
        expect(mocks.statusOf).not.toHaveBeenCalledWith(["hidden"]);
        await cancel();
    });

    it("replays events that arrived during the snapshot after it", async () => {
        mocks.lookup.mockResolvedValue(new Map([["a", info()]]));
        const snapshot = Promise.withResolvers<AppLiveStatusModel[]>();
        mocks.statusOf.mockReturnValueOnce(snapshot.promise);
        const { cancel, sent, handle } = await open();

        mocks.statusOf.mockResolvedValueOnce([status("a", "ERROR", 0)]);
        await handle({ appId: "a" });
        expect(mocks.statusOf).toHaveBeenCalledOnce();
        snapshot.resolve([status("a", "DEPLOYING", 0)]);

        await vi.waitFor(() => expect(sent).toEqual([[status("a", "DEPLOYING", 0)], status("a", "ERROR", 0)]));
        await cancel();
    });

    it("stops reporting Apps the viewer can no longer read", async () => {
        mocks.lookup.mockResolvedValue(new Map([["a", info()]]));
        const { cancel, handle } = await open();
        await vi.waitFor(() => expect(mocks.statusOf).toHaveBeenCalledOnce());
        const current = { ...session };
        mocks.recheck.mockResolvedValue(current);
        mocks.canRead.mockReturnValue(false);

        await vi.advanceTimersByTimeAsync(30_000);
        expect(mocks.canRead).toHaveBeenCalledWith(current, "a");
        mocks.lookup.mockResolvedValue(new Map());
        await handle({ appId: "a" });

        expect(mocks.lookup).toHaveBeenLastCalledWith(current);
        expect(mocks.statusOf).toHaveBeenCalledOnce();
        await cancel();
    });

    it("unsubscribes and clears its timers when cancelled during the snapshot", async () => {
        const snapshot = Promise.withResolvers<AppLiveStatusModel[]>();
        mocks.statusOf.mockReturnValue(snapshot.promise);
        const response = await GET();
        const cancelled = response.body?.cancel();
        snapshot.resolve([]);
        await cancelled;
        await Promise.resolve();
        expect(mocks.subscribe).toHaveBeenCalledOnce();
        expect(mocks.unsubscribe).toHaveBeenCalledOnce();
        expect(vi.getTimerCount()).toBe(0);
    });

    it("ends once the live-change connection came back, so the browser starts over from a snapshot", async () => {
        const { pump, reconnected } = await open();

        reconnected();

        await pump;
        expect(mocks.unsubscribe).toHaveBeenCalledOnce();
        expect(vi.getTimerCount()).toBe(0);
    });

    it("closes once the session ends or the member leaves the Organization", async () => {
        const { pump } = await open();
        mocks.recheck.mockResolvedValue(null);

        await vi.advanceTimersByTimeAsync(30_000);
        await pump;
        expect(mocks.unsubscribe).toHaveBeenCalledOnce();
        expect(vi.getTimerCount()).toBe(0);
    });
});
