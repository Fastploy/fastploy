import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import LogsStreamed from "./logs-streamed";

describe("Replica log streaming", () => {
    afterEach(() => {
        cleanup();
        vi.unstubAllGlobals();
    });

    it("ignores heartbeats, preserves fragmented log text, and reconnects after a failure without losing evidence", async () => {
        const source = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>();
        const body = new ReadableStream<Uint8Array>({ start: (controller) => source.resolve(controller) });
        const fetchMock = vi
            .fn()
            .mockResolvedValueOnce(new Response(body))
            .mockResolvedValueOnce(new Response(`data: ${JSON.stringify("reconnected\n")}\n\n`));
        vi.stubGlobal("fetch", fetchMock);
        render(<LogsStreamed replicas={[{ replicaId: "pod" }]} />);
        await screen.findByText("Live stream connected");
        const controller = await source.promise;
        const encoder = new TextEncoder();
        await act(async () => {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify("partial ")}\n\n: heartbeat\n\n`));
            controller.enqueue(encoder.encode("da"));
            controller.enqueue(encoder.encode(`ta: ${JSON.stringify("☃\n")}\n\n`));
        });
        expect(await screen.findByText("partial ☃")).toBeTruthy();
        expect(screen.getByRole("log").textContent).not.toContain("heartbeat");
        await act(async () => controller.error(new Error("Connection lost")));
        expect(await screen.findByText("Reconnecting…")).toBeTruthy();
        expect(screen.getByText("partial ☃")).toBeTruthy();
        fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
        expect(await screen.findByText("reconnected")).toBeTruthy();
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("says it is still connecting after a while, and Reconnect asks again instead of waiting on the first request", async () => {
        vi.useFakeTimers();
        const fetchMock = vi
            .fn()
            .mockImplementationOnce(
                (_url: string, init: RequestInit) =>
                    new Promise((_resolve, reject) =>
                        init.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError"))),
                    ),
            )
            .mockResolvedValueOnce(new Response(`data: ${JSON.stringify("postgres ready\n")}\n\n`));
        vi.stubGlobal("fetch", fetchMock);
        const { unmount } = render(<LogsStreamed replicas={[{ replicaId: "db" }]} />);
        try {
            await act(async () => vi.advanceTimersByTimeAsync(16));
            expect(screen.getByText("Connecting…")).toBeTruthy();
            expect(screen.queryByRole("button", { name: "Reconnect" })).toBeNull();
            await act(async () => vi.advanceTimersByTimeAsync(8_000));
            expect(screen.getByText("Still connecting to the log stream")).toBeTruthy();
            fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
            await act(async () => vi.advanceTimersByTimeAsync(16));
            expect(fetchMock).toHaveBeenCalledTimes(2);
            expect(screen.getByRole("log").textContent).toContain("postgres ready");
        } finally {
            unmount();
            vi.useRealTimers();
        }
    });

    it("counts only the lines it shows, leaving out blank ones", async () => {
        const text = "first\n\n   \nsecond\n";
        vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(`data: ${JSON.stringify(text)}\n\n`)));
        render(<LogsStreamed replicas={[{ replicaId: "pod" }]} />);
        expect(await screen.findByText("second")).toBeTruthy();
        expect(screen.getByText("2 lines")).toBeTruthy();
    });

    it("automatically resumes a paused stream without duplicating replayed records", async () => {
        vi.useFakeTimers();
        const original = "2026-09-20T10:00:00.123456789Z first\n";
        const missed = "2026-09-20T10:00:01Z missed\n";
        const fetchMock = vi
            .fn()
            .mockResolvedValueOnce(new Response(`data: ${JSON.stringify(original)}\n\n`))
            .mockResolvedValueOnce(new Response(`data: ${JSON.stringify(original + missed)}\n\n`));
        vi.stubGlobal("fetch", fetchMock);
        const { unmount } = render(<LogsStreamed replicas={[{ replicaId: "pod" }]} />);
        try {
            await act(async () => vi.advanceTimersByTimeAsync(16));
            fireEvent.click(screen.getByRole("button", { name: "Pause log stream" }));
            await act(async () => vi.advanceTimersByTimeAsync(1016));
            expect(JSON.parse(fetchMock.mock.calls[1][1].body).sinceTime).toBe("2026-09-20T10:00:00Z");
            expect(screen.getByRole("log").textContent).not.toContain("missed");
            fireEvent.click(screen.getByRole("button", { name: "Resume log stream" }));
            expect(screen.getByRole("log").textContent?.match(/first/g)).toHaveLength(1);
            expect(screen.getByRole("log").textContent).toContain("missed");
        } finally {
            unmount();
            vi.useRealTimers();
        }
    });
});

it("buffers paused messages, keeps the line limit, and releases the reader on unmount", async () => {
    const source = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>();
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({ start: (controller) => source.resolve(controller), cancel });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(body)));
    const { unmount } = render(<LogsStreamed replicas={[{ replicaId: "buffered-pod" }]} linesCount={2} />);
    await screen.findByText("Live stream connected");
    const controller = await source.promise;
    const encoder = new TextEncoder();
    await act(async () => controller.enqueue(encoder.encode(`data: ${JSON.stringify("first\nsecond\n")}\n\n`)));
    await screen.findByText("second");
    fireEvent.click(screen.getByRole("button", { name: "Pause log stream" }));
    await act(async () => controller.enqueue(encoder.encode(`data: ${JSON.stringify("third\nfourth\n")}\n\n`)));
    expect(await screen.findByText(/2 new lines buffered/)).toBeTruthy();
    expect(screen.queryByText("third")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Resume log stream" }));
    expect(screen.queryByText("first")).toBeNull();
    expect(screen.getByText("third")).toBeTruthy();
    expect(screen.getByText("fourth")).toBeTruthy();
    unmount();
    await act(async () => {});
    expect(cancel).toHaveBeenCalledTimes(1);
    vi.unstubAllGlobals();
});

it("keeps each row mounted when a full buffer drops its oldest line", async () => {
    const source = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>();
    const body = new ReadableStream<Uint8Array>({ start: (controller) => source.resolve(controller) });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(body)));
    const { unmount } = render(<LogsStreamed replicas={[{ replicaId: "full-pod" }]} linesCount={2} />);
    const controller = await source.promise;
    const send = (text: string) =>
        act(async () => controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(text)}\n\n`)));
    await send("alpha\nbravo\n");
    const bravo = await screen.findByText("bravo");
    await send("charlie\n");
    await screen.findByText("charlie");
    expect(screen.queryByText("alpha")).toBeNull();
    expect(screen.getByText("bravo")).toBe(bravo);
    unmount();
    vi.unstubAllGlobals();
});

it("narrows the stream by level and search, counts active filters, and exports what is visible", async () => {
    vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(new Response(`data: ${JSON.stringify("[ERROR] boom\n[INFO] hello\n")}\n\n`)),
    );
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    render(<LogsStreamed replicas={[{ replicaId: "filtered-pod" }]} />);
    await screen.findByText("hello");

    fireEvent.click(screen.getByRole("button", { name: "Filters" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Error" }));
    expect(screen.queryByText("hello")).toBeNull();
    expect(screen.getByText("1 line")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Filters/ }).textContent).toContain("1");
    fireEvent.click(screen.getByRole("button", { name: "Reset filters" }));
    expect(screen.getByText("hello")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Reset filters" })).toBeNull();

    fireEvent.change(screen.getByPlaceholderText("Search logs…"), { target: { value: "HELLO" } });
    expect(screen.queryByText("boom")).toBeNull();
    expect(screen.getByText("hello")).toBeTruthy();

    const createObjectURL = vi.fn(() => "blob:logs");
    const revokeObjectURL = vi.fn();
    vi.stubGlobal(
        "URL",
        class extends URL {
            static override createObjectURL = createObjectURL;
            static override revokeObjectURL = revokeObjectURL;
        },
    );
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    fireEvent.pointerDown(screen.getByRole("button", { name: "Export logs" }), { button: 0, ctrlKey: false });
    fireEvent.click(screen.getByRole("menuitem", { name: /Download .txt/ }));
    expect(createObjectURL).toHaveBeenCalledOnce();
    expect((click.mock.contexts[0] as HTMLAnchorElement).download).toMatch(/^filtered-pod-.*\.log\.txt$/);
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:logs");
    click.mockRestore();

    fireEvent.pointerDown(screen.getByRole("button", { name: "Export logs" }), { button: 0, ctrlKey: false });
    fireEvent.click(screen.getByRole("menuitem", { name: /Copy visible lines/ }));
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith("[INFO] hello"));
    cleanup();
    vi.unstubAllGlobals();
});

it("reads as live while one Replica streams, and names the one that stopped with a Reconnect that starts it again", async () => {
    let refuse = true;
    const fetchMock = vi.fn((_url, init: RequestInit) => {
        const { replicaId } = JSON.parse(String(init.body)) as { replicaId: string };
        if (replicaId === "rep-2" && refuse) {
            refuse = false;
            return Promise.resolve(new Response("Replica not found.", { status: 404 }));
        }
        const text = `data: ${JSON.stringify(`2026-12-17T10:00:00Z ${replicaId} streams\n`)}\n\n`;
        const encoded = new TextEncoder().encode(text);
        return Promise.resolve(
            new Response(new ReadableStream({ start: (controller) => controller.enqueue(encoded) })),
        );
    });
    vi.stubGlobal("fetch", fetchMock);
    const replicas = [
        { replicaId: "rep-1", name: "Replica 1" },
        { replicaId: "rep-2", name: "Replica 2" },
    ];
    render(<LogsStreamed replicas={replicas} />);
    expect(await screen.findByText("Replica 2 stopped streaming")).toBeTruthy();
    expect(screen.getByText("Live stream connected")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
    await vi.waitFor(() => expect(screen.getByRole("log").textContent).toContain("rep-2 streams"));
    expect(screen.queryByText("Replica 2 stopped streaming")).toBeNull();
    expect(screen.queryByRole("button", { name: "Reconnect" })).toBeNull();
    cleanup();
    vi.unstubAllGlobals();
});
