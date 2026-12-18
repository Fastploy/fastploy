// @vitest-environment jsdom

import { act, renderHook, waitFor } from "@testing-library/react";
import {
    type LogSource,
    mergeByTime,
    overallConnection,
    type StreamedLogLine,
    useReplicaLogStream,
} from "./use-replica-log-stream";

afterEach(() => vi.unstubAllGlobals());

const sse = (text: string) => `data: ${JSON.stringify(text)}\n\n`;

it("owns each reader across replica switches and cancels on unmount", async () => {
    const cancels = [vi.fn(), vi.fn()];
    const signals: AbortSignal[] = [];
    let index = 0;
    vi.stubGlobal(
        "fetch",
        vi.fn((_url, init: RequestInit) => {
            if (init.signal) signals.push(init.signal);
            const cancel = cancels[index++];
            return Promise.resolve(new Response(new ReadableStream<Uint8Array>({ cancel })));
        }),
    );
    const { result, rerender, unmount } = renderHook(
        ({ replicas }) => useReplicaLogStream({ replicas, lineCount: 100 }),
        { initialProps: { replicas: [{ replicaId: "first" }] as LogSource[] } },
    );
    await waitFor(() => expect(result.current.isConnected).toBe(true));
    rerender({ replicas: [{ replicaId: "second" }] });
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    expect(cancels[0]).toHaveBeenCalledTimes(1);
    await act(async () => unmount());
    expect(cancels[1]).toHaveBeenCalledTimes(1);
    expect(signals.every((signal) => !signal.aborted)).toBe(true);
});

it("reads several Replicas as one log in time order, each line marked with its Replica, until each is connected", async () => {
    const answers: Record<string, string> = {
        "rep-1": sse("2026-12-17T10:00:00Z one first\n2026-12-17T10:00:02Z one third\n"),
        "rep-2": sse("2026-12-17T10:00:01Z two second\n2026-12-17T10:00:03Z two fourth\n"),
    };
    const asked: string[] = [];
    vi.stubGlobal(
        "fetch",
        vi.fn((_url, init: RequestInit) => {
            const { replicaId } = JSON.parse(String(init.body)) as { replicaId: string };
            asked.push(replicaId);
            return Promise.resolve(new Response(answers[replicaId]));
        }),
    );
    const replicas: LogSource[] = [
        { replicaId: "rep-1", name: "Replica 1", detail: "fsn-1" },
        { replicaId: "rep-2", name: "Replica 2", detail: "fsn-2" },
    ];
    const { result, unmount } = renderHook(() => useReplicaLogStream({ replicas, lineCount: 100 }));
    await waitFor(() => expect(result.current.lines).toHaveLength(4));
    expect(asked.sort()).toEqual(["rep-1", "rep-2"]);
    expect(result.current.lines.map(({ message, source }) => `${source?.name}: ${message}`)).toEqual([
        "Replica 1: one first",
        "Replica 2: two second",
        "Replica 1: one third",
        "Replica 2: two fourth",
    ]);
    expect(result.current.lines[1]?.source).toEqual({ name: "Replica 2", detail: "fsn-2" });
    expect(new Set(result.current.lines.map(({ id }) => id)).size).toBe(4);
    unmount();
});

it("marks no line when it reads one Replica", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(sse("2026-12-17T10:00:00Z only\n"))));
    const replicas: LogSource[] = [{ replicaId: "rep-1", name: "Replica 1" }];
    const { result, unmount } = renderHook(() => useReplicaLogStream({ replicas, lineCount: 100 }));
    await waitFor(() => expect(result.current.lines).toHaveLength(1));
    expect(result.current.lines[0]?.source).toBeUndefined();
    unmount();
});

const line = (id: string, at: number): StreamedLogLine => ({
    id,
    at,
    timestamp: null,
    rawTimestamp: null,
    message: id,
    level: "info",
});

it("merges lines by time, keeps a line of the same time after those already there, and keeps the newest", () => {
    const current = [line("a", 1), line("c", 3)];
    expect(mergeByTime(current, [], 5)).toBe(current);
    expect(mergeByTime(current, [line("b", 2), line("d", 4)], 5).map(({ id }) => id)).toEqual(["a", "b", "c", "d"]);
    expect(mergeByTime(current, [line("c2", 3)], 5).map(({ id }) => id)).toEqual(["a", "c", "c2"]);
    expect(mergeByTime(current, [line("b", 2), line("d", 4)], 2).map(({ id }) => id)).toEqual(["c", "d"]);
});

it("says several streams are connected while any streams, and disconnected only once every one ended", () => {
    expect(overallConnection([])).toBe("loading");
    expect(overallConnection(["connected", "loading"])).toBe("connected");
    expect(overallConnection(["connected", "disconnected"])).toBe("connected");
    expect(overallConnection(["reconnecting", "loading", "disconnected"])).toBe("reconnecting");
    expect(overallConnection(["loading", "disconnected"])).toBe("loading");
    expect(overallConnection(["disconnected", "disconnected"])).toBe("disconnected");
});

/** A stream that stays open after its lines, as a Replica's log does while it runs. */
const openStream = (text: string) =>
    new Response(
        new ReadableStream<Uint8Array>({
            start: (controller) => controller.enqueue(new TextEncoder().encode(sse(text))),
        }),
    );
const refused = () => new Response("Replica not found.", { status: 404 });
const replicaOf = (init: RequestInit) => (JSON.parse(String(init.body)) as { replicaId: string }).replicaId;
const twoReplicas: LogSource[] = [
    { replicaId: "rep-1", name: "Replica 1" },
    { replicaId: "rep-2", name: "Replica 2" },
];

it("keeps the refusal of a Replica that never streamed as the newest line, even once the buffer is full", async () => {
    vi.stubGlobal(
        "fetch",
        vi.fn((_url, init: RequestInit) =>
            Promise.resolve(
                replicaOf(init) === "rep-1"
                    ? openStream("2026-12-17T10:00:00Z one first\n2026-12-17T10:00:01Z one second\n")
                    : refused(),
            ),
        ),
    );
    const { result, unmount } = renderHook(() => useReplicaLogStream({ replicas: twoReplicas, lineCount: 2 }));
    await waitFor(() => expect(result.current.lines.some(({ source }) => source?.name === "Replica 2")).toBe(true));
    await waitFor(() => expect(result.current.lines.some(({ message }) => message === "one second")).toBe(true));
    expect(result.current.lines.map(({ message }) => message)).toEqual(["one second", "[ERROR] Replica not found."]);
    unmount();
});

it("stays connected while one Replica streams, names the one that stopped, and starts that one again on Reconnect", async () => {
    let refuse = true;
    const fetchMock = vi.fn((_url, init: RequestInit) => {
        if (replicaOf(init) === "rep-1") return Promise.resolve(openStream("2026-12-17T10:00:00Z one first\n"));
        const answer = refuse ? refused() : openStream("2026-12-17T10:00:02Z two back\n");
        refuse = false;
        return Promise.resolve(answer);
    });
    vi.stubGlobal("fetch", fetchMock);
    const { result, unmount } = renderHook(() => useReplicaLogStream({ replicas: twoReplicas, lineCount: 100 }));
    await waitFor(() => expect(result.current.disconnected).toEqual([twoReplicas[1]]));
    expect(result.current.isConnected).toBe(true);
    act(() => result.current.reconnect());
    await waitFor(() => expect(result.current.lines.map(({ message }) => message)).toContain("two back"));
    expect(result.current.disconnected).toEqual([]);
    expect(fetchMock.mock.calls.map(([, init]) => replicaOf(init))).toEqual(["rep-1", "rep-2", "rep-2"]);
    unmount();
});

it("names no stopped Replica once every stream ended, as the console then says it is disconnected", async () => {
    vi.stubGlobal(
        "fetch",
        vi.fn(() => Promise.resolve(refused())),
    );
    const { result, unmount } = renderHook(() => useReplicaLogStream({ replicas: twoReplicas, lineCount: 100 }));
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(result.current.isConnected).toBe(false);
    expect(result.current.disconnected).toEqual([]);
    unmount();
});
