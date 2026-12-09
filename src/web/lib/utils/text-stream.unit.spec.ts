// @vitest-environment jsdom

import { TextStream } from "./text-stream";

afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
});

it("keeps retrying transient failures with bounded delay and wakes when connectivity returns", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("unavailable", { status: 503 })));
    const stream = new TextStream();
    const disconnected = vi.fn();
    const following = stream.follow(async () => {
        await stream.connect("/logs", {});
    }, disconnected);
    await vi.advanceTimersByTimeAsync(90_000);
    expect(fetch).toHaveBeenCalledTimes(12);
    expect(disconnected).toHaveBeenLastCalledWith(true, expect.any(Error));
    window.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(0);
    expect(fetch).toHaveBeenCalledTimes(13);
    stream.stop();
    await following;
    expect(vi.getTimerCount()).toBe(0);
});

it.each([400, 401, 403, 404])("does not retry permanent HTTP %s errors", async (status) => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("denied", { status })));
    const stream = new TextStream();
    const disconnected = vi.fn();
    await stream.follow(async () => {
        await stream.connect("/logs", {});
    }, disconnected);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetch).toHaveBeenCalledOnce();
    expect(disconnected).toHaveBeenCalledWith(false, expect.any(Error));
});

it("cancels the response reader without aborting an established fetch", async () => {
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({ cancel });
    let signal: AbortSignal | undefined;
    vi.stubGlobal(
        "fetch",
        vi.fn((_url, init: RequestInit) => {
            signal = init.signal ?? undefined;
            return Promise.resolve(new Response(body));
        }),
    );
    const stream = new TextStream();
    await stream.connect("/logs", {});
    const pending = stream.chunks().next();
    stream.stop();
    stream.stop();
    expect(await pending).toEqual({ done: true, value: undefined });
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(signal?.aborted).toBe(false);
    expect(body.locked).toBe(false);
});

it("aborts a pending fetch and cancels a response delivered after stop", async () => {
    const response = Promise.withResolvers<Response>();
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({ cancel });
    let signal: AbortSignal | undefined;
    vi.stubGlobal(
        "fetch",
        vi.fn((_url, init: RequestInit) => {
            signal = init.signal ?? undefined;
            return response.promise;
        }),
    );
    const stream = new TextStream();
    const connected = stream.connect("/logs", {});
    await Promise.resolve();
    stream.stop();
    response.resolve(new Response(body));
    expect(await connected).toBe(false);
    expect(signal?.aborted).toBe(true);
    expect(cancel).toHaveBeenCalledTimes(1);
});

it("decodes split UTF-8 and releases the reader at EOF", async () => {
    const bytes = new TextEncoder().encode("hello 🌍");
    const body = new ReadableStream<Uint8Array>({
        start(controller) {
            controller.enqueue(bytes.slice(0, -2));
            controller.enqueue(bytes.slice(-2));
            controller.close();
        },
    });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(body)));
    const stream = new TextStream();
    await stream.connect("/logs", {});
    const chunks: string[] = [];
    for await (const chunk of stream.chunks()) chunks.push(chunk);
    expect(chunks.join("")).toBe("hello 🌍");
    expect(body.locked).toBe(false);
});

it("preserves real stream errors and releases their reader", async () => {
    let fail: () => void = () => {};
    const body = new ReadableStream<Uint8Array>({
        start(controller) {
            fail = () => controller.error(new Error("network lost"));
        },
    });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(body)));
    const stream = new TextStream();
    await stream.connect("/logs", {});
    const next = stream.chunks().next();
    fail();
    await expect(next).rejects.toThrow("network lost");
    expect(body.locked).toBe(false);
});

it("handles a rejected cancellation without leaking its rejection", async () => {
    const body = new ReadableStream<Uint8Array>({ cancel: () => Promise.reject(new Error("already closed")) });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(body)));
    const stream = new TextStream();
    await stream.connect("/logs", {});
    const next = stream.chunks().next();
    stream.stop();
    expect(await next).toEqual({ done: true, value: undefined });
    expect(body.locked).toBe(false);
});

it("skips a connection discarded in the same turn by effect cleanup", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const stream = new TextStream();
    const connected = stream.connect("/logs", {});
    stream.stop();
    await expect(connected).resolves.toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
});

it("settles an aborted pending fetch as a stopped connection", async () => {
    vi.stubGlobal(
        "fetch",
        vi.fn(
            (_url, init: RequestInit) =>
                new Promise<Response>((_resolve, reject) => {
                    init.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
                }),
        ),
    );
    const stream = new TextStream();
    const connected = stream.connect("/logs", {});
    await Promise.resolve();
    stream.stop();
    await expect(connected).resolves.toBe(false);
});

it("does not abort a completed request when the consumer later unmounts", async () => {
    let signal: AbortSignal | undefined;
    vi.stubGlobal(
        "fetch",
        vi.fn((_url, init: RequestInit) => {
            signal = init.signal ?? undefined;
            return Promise.resolve(new Response("finished"));
        }),
    );
    const stream = new TextStream();
    await stream.connect("/logs", {});
    for await (const _chunk of stream.chunks()) {
    }
    stream.stop();
    expect(signal?.aborted).toBe(false);
});

it("says a refused stream's problem detail, or its title, rather than its JSON", async () => {
    const problem = (body: object) =>
        new Response(JSON.stringify(body), { status: 404, headers: { "content-type": "application/problem+json" } });
    vi.stubGlobal(
        "fetch",
        vi
            .fn()
            .mockResolvedValueOnce(
                problem({ type: "about:blank", title: "Not Found", status: 404, detail: "No such App." }),
            )
            .mockResolvedValueOnce(problem({ type: "about:blank", title: "Not Found", status: 404 }))
            .mockResolvedValueOnce(problem({ unexpected: true })),
    );
    for (const message of ["No such App.", "Not Found", "Unable to connect to the stream."]) {
        await expect(new TextStream().connect("/logs", {})).rejects.toThrow(message);
    }
});
