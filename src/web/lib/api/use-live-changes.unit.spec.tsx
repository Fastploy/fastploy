import { EventEmitter } from "node:events";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { act, render } from "@testing-library/react";
import type { LiveSubscribeAnswer } from "@/shared/api/live";
import { resetLiveRooms } from "./live-rooms";
import { subscriptionsFor, useLiveChanges } from "./use-live-changes";

/** How long the rooms joined together are gathered before what they cover is read. */
const BURST_MS = 75;
const appId = "app-web-170e0559";

/** A Socket.IO client stand-in: what the hook emits, the server's answers it waits for, and server events. */
function fakeSocket() {
    const events = new EventEmitter();
    return {
        id: "connection-1" as string | undefined,
        connected: true,
        active: true,
        emitted: [] as [string, unknown][],
        waiting: [] as ((answer: LiveSubscribeAnswer) => void)[],
        connect: vi.fn(),
        emit(event: string, payload: unknown, acknowledge?: (answer: LiveSubscribeAnswer) => void) {
            this.emitted.push([event, payload]);
            if (acknowledge) this.waiting.push(acknowledge);
            return this;
        },
        on(event: string, handler: (...args: unknown[]) => void) {
            events.on(event, handler);
            return this;
        },
        off(event: string, handler: (...args: unknown[]) => void) {
            events.off(event, handler);
            return this;
        },
        deliver(event: string, payload?: unknown) {
            events.emit(event, payload);
        },
        /** The server answers every subscription waiting for one. */
        answer(answer: LiveSubscribeAnswer) {
            for (const acknowledge of this.waiting.splice(0)) acknowledge(answer);
        },
        /** A new connection, as after the API restarted. */
        reconnect(id: string) {
            this.connected = false;
            this.deliver("disconnect", "transport close");
            this.waiting.length = 0;
            this.id = id;
            this.connected = true;
            this.deliver("connect");
        },
    };
}

function Watch({ queryKey }: { queryKey: unknown[] }) {
    useQuery({ queryKey });
    return null;
}
function Live({ socket }: { socket: ReturnType<typeof fakeSocket> }) {
    useLiveChanges(true, socket as never);
    return null;
}

let queryClient: QueryClient;
let socket: ReturnType<typeof fakeSocket>;
beforeEach(() => {
    queryClient = new QueryClient({ defaultOptions: { queries: { queryFn: () => null } } });
    socket = fakeSocket();
    resetLiveRooms();
});

const page = (keys: unknown[][]) => (
    <QueryClientProvider client={queryClient}>
        <Live socket={socket} />
        {keys.map((queryKey) => (
            <Watch key={JSON.stringify(queryKey)} queryKey={queryKey} />
        ))}
    </QueryClientProvider>
);
const mount = (keys: unknown[][]) => render(page(keys));

/** The keys of the queries each read-again of the spy covered, in order. */
function readsOf(invalidate: { mock: { calls: unknown[][] } }) {
    return invalidate.mock.calls.flatMap(([filters]) => {
        const predicate = (filters as { predicate?: (query: unknown) => boolean } | undefined)?.predicate;
        if (!predicate) return [];
        return [
            queryClient
                .getQueryCache()
                .getAll()
                .filter((query) => predicate(query))
                .map((query) => query.queryKey),
        ];
    });
}

function useFakeClock() {
    vi.useFakeTimers();
    onTestFinished(() => {
        vi.useRealTimers();
    });
}

describe("subscriptionsFor", () => {
    it("joins the rooms the mounted queries need, by their keys", () => {
        expect(
            subscriptionsFor([
                ["app", "apps", appId, "ports", {}],
                ["app", "apps", appId, {}],
                ["app", "stacks", "s-1", {}],
                ["app", "computes", "c-1", {}],
                ["app", "computes", {}],
                ["app", "backups", {}],
                ["app", "domains", {}],
                ["app", "alerts", {}],
                ["app", "me", {}],
                ["app", "projects", {}],
                ["app", "overview", {}],
                ["app", "monitoring", "computes", {}],
                ["v1", "projects", {}],
            ]),
        ).toEqual([
            { topic: "app", id: appId },
            { topic: "stack", id: "s-1" },
            { topic: "compute", id: "c-1" },
            { topic: "backups" },
            { topic: "domains" },
            { topic: "admins" },
            { topic: "organization" },
        ]);
    });
});

describe("useLiveChanges", () => {
    it("subscribes what mounted queries need, and unsubscribes when they unmount", () => {
        const view = mount([["app", "apps", appId, {}]]);
        expect(socket.emitted).toEqual([["subscribe", { topic: "app", id: appId }]]);
        view.rerender(
            <QueryClientProvider client={queryClient}>
                <Live socket={socket} />
            </QueryClientProvider>,
        );
        expect(socket.emitted.at(-1)).toEqual(["unsubscribe", { topic: "app", id: appId }]);
        view.unmount();
    });

    it("joins the rooms of the Apps a canvas lists, and reads the canvas again when one of them changes", async () => {
        const canvasKey = ["app", "projects", "p-1", "canvas", {}];
        queryClient.setQueryDefaults(canvasKey, { queryFn: () => ({ apps: [{ id: appId }] }) });
        mount([canvasKey]);
        await vi.waitFor(() => expect(socket.emitted).toContainEqual(["subscribe", { topic: "app", id: appId }]));
        useFakeClock();
        const invalidate = vi.spyOn(queryClient, "invalidateQueries");
        socket.deliver("changed", { topic: "app", id: appId });
        socket.deliver("changed", { topic: "app", id: "app-other-170e0559" });
        act(() => {
            vi.advanceTimersByTime(300);
        });
        expect(invalidate.mock.calls.map(([filters]) => filters)).toEqual([
            { queryKey: ["app", "apps", appId] },
            { queryKey: ["app", "projects", "p-1", "canvas", {}] },
            { queryKey: ["app", "apps", "app-other-170e0559"] },
        ]);
    });

    it("joins the room of a Deployment page's App, and reads the page again when the App changes", async () => {
        const pageKey = ["app", "deployments", "d-1", {}];
        const summaryKey = ["app", "deployments", "summary", {}];
        queryClient.setQueryDefaults(pageKey, { queryFn: () => ({ app: { id: appId } }) });
        queryClient.setQueryDefaults(summaryKey, { queryFn: () => ({ active: 0 }) });
        mount([pageKey, summaryKey]);
        await vi.waitFor(() => expect(socket.emitted).toContainEqual(["subscribe", { topic: "app", id: appId }]));
        useFakeClock();
        const invalidate = vi.spyOn(queryClient, "invalidateQueries");
        socket.deliver("changed", { topic: "app", id: appId });
        act(() => {
            vi.advanceTimersByTime(300);
        });
        expect(invalidate.mock.calls.map(([filters]) => filters)).toEqual([
            { queryKey: ["app", "apps", appId] },
            { queryKey: pageKey },
        ]);
    });

    it("joins the rooms of the Apps whose domains the Domains page lists, and reads it again when one of them changes", async () => {
        const listKey = ["app", "domains", {}];
        const checkedKey = ["app", "domains", "checked", {}];
        const appDomain = (id: string) => ({ app: { id } });
        queryClient.setQueryDefaults(listKey, {
            queryFn: () => ({
                domains: [{ appDomains: [appDomain(appId)] }],
                builtIn: [{ appDomains: [appDomain("app-db-1")] }],
            }),
        });
        queryClient.setQueryDefaults(checkedKey, { queryFn: () => [{ appDomains: [appDomain(appId)] }] });
        mount([listKey, checkedKey]);
        await vi.waitFor(() =>
            expect(socket.emitted).toEqual(
                expect.arrayContaining([
                    ["subscribe", { topic: "domains" }],
                    ["subscribe", { topic: "app", id: appId }],
                    ["subscribe", { topic: "app", id: "app-db-1" }],
                ]),
            ),
        );
        useFakeClock();
        const invalidate = vi.spyOn(queryClient, "invalidateQueries");
        socket.deliver("changed", { topic: "app", id: "app-db-1" });
        act(() => {
            vi.advanceTimersByTime(300);
        });
        expect(invalidate.mock.calls.map(([filters]) => filters)).toEqual([
            { queryKey: ["app", "apps", "app-db-1"] },
            { queryKey: listKey },
        ]);
    });

    it("turns a burst of changes into one invalidation per key", () => {
        useFakeClock();
        mount([["app", "apps", appId, {}]]);
        const invalidate = vi.spyOn(queryClient, "invalidateQueries");
        for (let change = 0; change < 5; change += 1) socket.deliver("changed", { topic: "app", id: appId });
        socket.deliver("changed", { topic: "app", id: "../secrets" });
        act(() => {
            vi.advanceTimersByTime(299);
        });
        expect(invalidate).not.toHaveBeenCalled();
        act(() => {
            vi.advanceTimersByTime(1);
        });
        expect(invalidate).toHaveBeenCalledExactlyOnceWith({ queryKey: ["app", "apps", appId] });
    });

    it("reads what its rooms cover once the server joined them on the first connection, as it may have changed before", async () => {
        useFakeClock();
        socket.connected = false;
        mount([
            ["app", "apps", appId, {}],
            ["app", "me", {}],
            ["app", "builds", {}],
        ]);
        const invalidate = vi.spyOn(queryClient, "invalidateQueries");
        expect(socket.emitted).toEqual([]);
        socket.connected = true;
        socket.deliver("connect");
        expect(socket.emitted).toEqual([
            ["subscribe", { topic: "app", id: appId }],
            ["subscribe", { topic: "organization" }],
        ]);
        await vi.advanceTimersByTimeAsync(1_000);
        expect(invalidate).not.toHaveBeenCalled();

        socket.answer("joined");
        await vi.advanceTimersByTimeAsync(BURST_MS);
        expect(readsOf(invalidate)).toEqual([
            [
                ["app", "apps", appId, {}],
                ["app", "me", {}],
            ],
        ]);
    });

    it("reads once for the rooms joined within a moment of each other, counted from the first", async () => {
        useFakeClock();
        mount([
            ["app", "apps", appId, {}],
            ["app", "me", {}],
        ]);
        const invalidate = vi.spyOn(queryClient, "invalidateQueries");
        const [app, organization] = socket.waiting.splice(0);
        app?.("joined");
        await vi.advanceTimersByTimeAsync(BURST_MS - 5);
        organization?.("joined");
        await vi.advanceTimersByTimeAsync(5);
        expect(readsOf(invalidate)).toEqual([
            [
                ["app", "apps", appId, {}],
                ["app", "me", {}],
            ],
        ]);
    });

    it("reads only what a room joined later covers", async () => {
        useFakeClock();
        const view = mount([["app", "apps", appId, {}]]);
        socket.answer("joined");
        await vi.advanceTimersByTimeAsync(BURST_MS);
        const invalidate = vi.spyOn(queryClient, "invalidateQueries");

        view.rerender(
            page([
                ["app", "apps", appId, {}],
                ["app", "me", {}],
            ]),
        );
        expect(socket.emitted.at(-1)).toEqual(["subscribe", { topic: "organization" }]);
        socket.answer("joined");
        await vi.advanceTimersByTimeAsync(BURST_MS);
        expect(readsOf(invalidate)).toEqual([[["app", "me", {}]]]);
    });

    it("after a reconnect, reads once its rooms are joined again, up to 3 s later, and only while the page is visible", async () => {
        useFakeClock();
        mount([["app", "apps", appId, {}]]);
        socket.answer("joined");
        await vi.advanceTimersByTimeAsync(BURST_MS);
        const invalidate = vi.spyOn(queryClient, "invalidateQueries");
        vi.spyOn(Math, "random").mockReturnValue(0.5);

        // Every page reconnects at once after the API restarted: each waits a moment of its own before reading.
        socket.reconnect("connection-2");
        expect(socket.emitted.at(-1)).toEqual(["subscribe", { topic: "app", id: appId }]);
        socket.answer("joined");
        await vi.advanceTimersByTimeAsync(1_499);
        expect(invalidate).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(readsOf(invalidate)).toEqual([[["app", "apps", appId, {}]]]);

        // A hidden tab reads once it is shown.
        let visibility: DocumentVisibilityState = "hidden";
        vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
        socket.reconnect("connection-3");
        socket.answer("joined");
        await vi.advanceTimersByTimeAsync(10_000);
        expect(invalidate).toHaveBeenCalledOnce();
        visibility = "visible";
        document.dispatchEvent(new Event("visibilitychange"));
        expect(invalidate).toHaveBeenCalledTimes(2);
    });

    it("asks again, waiting longer each time, when joining failed, and never for a room it was refused", async () => {
        useFakeClock();
        mount([["app", "apps", appId, {}]]);
        const invalidate = vi.spyOn(queryClient, "invalidateQueries");
        const subscribes = () => socket.emitted.filter(([event]) => event === "subscribe").length;

        socket.answer("failed");
        await vi.advanceTimersByTimeAsync(999);
        expect(subscribes()).toBe(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(subscribes()).toBe(2);
        socket.answer("failed");
        await vi.advanceTimersByTimeAsync(1_999);
        expect(subscribes()).toBe(2);
        await vi.advanceTimersByTimeAsync(1);
        expect(subscribes()).toBe(3);
        expect(invalidate).not.toHaveBeenCalled();
        socket.answer("joined");
        await vi.advanceTimersByTimeAsync(BURST_MS);
        expect(invalidate).toHaveBeenCalledOnce();

        socket.reconnect("connection-2");
        socket.answer("refused");
        await vi.advanceTimersByTimeAsync(120_000);
        expect(subscribes()).toBe(4);
        expect(invalidate).toHaveBeenCalledOnce();
    });

    it("after a reconnect the server does not answer, reads anyway after 5 s, asks again, and reads again once joined", async () => {
        useFakeClock();
        mount([["app", "apps", appId, {}]]);
        socket.answer("joined");
        await vi.advanceTimersByTimeAsync(BURST_MS);
        const invalidate = vi.spyOn(queryClient, "invalidateQueries");
        vi.spyOn(Math, "random").mockReturnValue(0);

        socket.reconnect("connection-2");
        await vi.advanceTimersByTimeAsync(4_999);
        expect(invalidate).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(BURST_MS + 1);
        expect(invalidate).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(1_000);
        expect(socket.waiting).toHaveLength(2);

        // The first answer arrives late: the room was joined only now, so the page reads again; the second adds nothing.
        socket.waiting[0]?.("joined");
        await vi.advanceTimersByTimeAsync(BURST_MS);
        expect(invalidate).toHaveBeenCalledTimes(2);
        socket.waiting[1]?.("joined");
        await vi.advanceTimersByTimeAsync(60_000);
        expect(invalidate).toHaveBeenCalledTimes(2);
        expect(socket.emitted.filter(([event]) => event === "subscribe")).toHaveLength(3);
    });

    it("connects again when the server refused the connection or ended it, as when reading the session failed", async () => {
        useFakeClock();
        mount([["app", "apps", appId, {}]]);
        socket.connected = false;
        socket.active = false;
        socket.deliver("connect_error", new Error("Unauthorized"));
        await vi.advanceTimersByTimeAsync(1_999);
        expect(socket.connect).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(socket.connect).toHaveBeenCalledOnce();
        socket.deliver("connect_error", new Error("Unauthorized"));
        await vi.advanceTimersByTimeAsync(4_000);
        expect(socket.connect).toHaveBeenCalledTimes(2);

        // Once connected, a disconnect the server chose is followed by a new attempt, from the shortest wait.
        socket.connected = true;
        socket.id = "connection-2";
        socket.deliver("connect");
        socket.connected = false;
        socket.deliver("disconnect", "io server disconnect");
        await vi.advanceTimersByTimeAsync(2_000);
        expect(socket.connect).toHaveBeenCalledTimes(3);

        // A socket that reconnects on its own is left to it.
        socket.active = true;
        socket.deliver("connect_error", new Error("timeout"));
        await vi.advanceTimersByTimeAsync(120_000);
        expect(socket.connect).toHaveBeenCalledTimes(3);
    });

    it("joins its rooms again after the socket reconnects, and leaves them all when it unmounts", () => {
        const view = mount([["app", "me", {}]]);
        socket.emitted.length = 0;
        socket.reconnect("connection-2");
        expect(socket.emitted).toEqual([["subscribe", { topic: "organization" }]]);
        view.unmount();
        expect(socket.emitted.at(-1)).toEqual(["unsubscribe", { topic: "organization" }]);
    });

    it("refreshes an App during sustained updates", () => {
        useFakeClock();
        mount([["app", "apps", appId, {}]]);
        const invalidate = vi.spyOn(queryClient, "invalidateQueries");
        for (let i = 0; i < 50; i++) {
            socket.deliver("changed", { topic: "app", id: appId });
            act(() => {
                vi.advanceTimersByTime(200);
            });
        }
        expect(invalidate).toHaveBeenCalled();
    });

    it("coalesces changes during a slow read into one follow-up", async () => {
        useFakeClock();
        mount([["app", "apps", appId, {}]]);
        const pending = Promise.withResolvers<void>();
        const invalidate = vi.spyOn(queryClient, "invalidateQueries").mockReturnValueOnce(pending.promise);
        for (let i = 0; i < 5; i++) {
            socket.deliver("changed", { topic: "app", id: appId });
            await vi.advanceTimersByTimeAsync(400);
        }
        expect(invalidate).toHaveBeenCalledOnce();
        pending.resolve();
        await vi.advanceTimersByTimeAsync(400);
        expect(invalidate).toHaveBeenCalledTimes(2);
    });

    it("leaves the last App room when the canvas becomes empty", async () => {
        const key = ["app", "projects", "p-1", "canvas", {}];
        queryClient.setQueryDefaults(key, { queryFn: () => ({ apps: [{ id: appId }] }) });
        mount([key]);
        await vi.waitFor(() => expect(socket.emitted).toContainEqual(["subscribe", { topic: "app", id: appId }]));
        act(() => {
            queryClient.setQueryData(key, { apps: [] });
        });
        expect(socket.emitted).toContainEqual(["unsubscribe", { topic: "app", id: appId }]);
    });
});
