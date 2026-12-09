// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createElement } from "react";

import BuildLogsStreamed from "./build-logs-streamed";

/** Streamed text renders on the next animation frame. */
const nextFrame = () => act(async () => vi.advanceTimersByTimeAsync(16));

describe("BuildLogsStreamed", () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.stubGlobal(
            "fetch",
            vi.fn(
                async () =>
                    new Response(
                        JSON.stringify({
                            type: "about:blank",
                            title: "Bad Request",
                            status: 400,
                            detail: "Deployment log not found.",
                        }),
                        { status: 400, headers: { "content-type": "application/problem+json" } },
                    ),
            ),
        );
    });

    afterEach(() => {
        cleanup();
        vi.useRealTimers();
        vi.unstubAllGlobals();
    });

    it("does not retry a finished Deployment log", async () => {
        render(createElement(BuildLogsStreamed, { deploymentId: crypto.randomUUID() }));
        await act(async () => vi.advanceTimersByTimeAsync(0));
        await nextFrame();
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(screen.getByRole("log").textContent).toContain("Deployment log not found.");
    });

    it("shows a line before its newline arrives and keeps its row once it ends", async () => {
        const source = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>();
        vi.stubGlobal(
            "fetch",
            vi
                .fn()
                .mockResolvedValue(
                    new Response(new ReadableStream<Uint8Array>({ start: (controller) => source.resolve(controller) })),
                ),
        );
        const { unmount } = render(createElement(BuildLogsStreamed, { deploymentId: "tail", compact: true }));
        await act(async () => vi.advanceTimersByTimeAsync(0));
        const controller = await source.promise;
        const send = (text: string, offset: number) =>
            act(async () =>
                controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ text, offset })}\n\n`)),
            );
        fireEvent.click(screen.getByRole("switch"));
        await send("installing", 10);
        await nextFrame();
        const row = screen.getByText("installing");
        await send(" packages", 19);
        await nextFrame();
        expect(screen.getByText("installing packages")).toBe(row);
        await send("\nfinished\n", 29);
        await nextFrame();
        expect(screen.getByText("installing packages")).toBe(row);
        expect(screen.getByText("finished")).toBeTruthy();
        unmount();
    });

    it("continues retrying an outage beyond the old retry limit", async () => {
        vi.stubGlobal(
            "fetch",
            vi.fn().mockImplementation(async () => new Response("unavailable", { status: 503 })),
        );
        const { unmount } = render(createElement(BuildLogsStreamed, { deploymentId: crypto.randomUUID() }));
        await act(async () => vi.advanceTimersByTimeAsync(90_000));
        expect(fetch).toHaveBeenCalledTimes(12);
        expect(screen.getByText("Reconnecting…")).toBeTruthy();
        unmount();
        await act(async () => vi.advanceTimersByTimeAsync(30_000));
        expect(fetch).toHaveBeenCalledTimes(12);
    });

    it("preserves displayed logs and resumes after the last complete frame, ignoring heartbeats", async () => {
        const source = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>();
        const body = new ReadableStream<Uint8Array>({ start: (controller) => source.resolve(controller) });
        const fetchMock = vi
            .fn()
            .mockResolvedValueOnce(new Response(body))
            .mockResolvedValueOnce(
                new Response(`: heartbeat\n\ndata: ${JSON.stringify({ text: "second\n", offset: 13 })}\n\n`),
            );
        vi.stubGlobal("fetch", fetchMock);
        const { unmount } = render(createElement(BuildLogsStreamed, { deploymentId: "resume" }));
        await act(async () => vi.advanceTimersByTimeAsync(0));
        const controller = await source.promise;
        await act(async () =>
            controller.enqueue(
                new TextEncoder().encode(
                    `data: ${JSON.stringify({ text: "first\n", offset: 6 })}\n\ndata: {"text":"unfinished`,
                ),
            ),
        );
        await act(async () => controller.error(new Error("connection lost")));
        await nextFrame();
        expect(screen.getByRole("log").textContent).toContain("first");
        await act(async () => vi.advanceTimersByTimeAsync(1000));
        await nextFrame();
        expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({ deploymentId: "resume", offset: 6 });
        const text = screen.getByRole("log").textContent;
        expect(text?.match(/first/g)).toHaveLength(1);
        expect(text).toContain("second");
        expect(text).not.toContain("heartbeat");
        expect(text).not.toContain("unfinished");
        unmount();
    });
    it("cancels an open build log reader when its view closes", async () => {
        const cancel = vi.fn();
        let signal: AbortSignal | undefined;
        vi.stubGlobal(
            "fetch",
            vi.fn((_url, init: RequestInit) => {
                signal = init.signal ?? undefined;
                return Promise.resolve(new Response(new ReadableStream<Uint8Array>({ cancel })));
            }),
        );
        const { unmount } = render(createElement(BuildLogsStreamed, { deploymentId: "test-build" }));
        await act(async () => vi.advanceTimersByTimeAsync(0));
        await act(async () => unmount());
        expect(cancel).toHaveBeenCalledTimes(1);
        expect(signal?.aborted).toBe(false);
    });

    it("shows the log in plain words and the raw stream behind the switch", async () => {
        const raw =
            "[2026-09-18T13:08:56.496Z]: Build b0a05f4ae7492 queued.\n" +
            "2026-09-18T13:09:20.000000000Z #18 npm install\n" +
            "2026-09-18T13:09:21.000000000Z #19 copy /Caddyfile\n" +
            "2026-09-18T13:09:22.000000000Z #18 npm install\n" +
            "2026-09-18T13:09:23.000000000Z #18 6.062 added 91 packages\n";
        vi.stubGlobal(
            "fetch",
            vi
                .fn()
                .mockResolvedValue(
                    new Response(
                        `data: ${JSON.stringify({ text: raw, offset: new TextEncoder().encode(raw).length })}\n\n`,
                    ),
                ),
        );
        render(createElement(BuildLogsStreamed, { deploymentId: "deployment-1" }));
        await act(async () => vi.advanceTimersByTimeAsync(0));
        await nextFrame();
        const log = screen.getByRole("log");
        expect(log.textContent).toContain("Build queued.");
        expect(log.textContent).not.toContain("b0a05f4ae7492");
        expect(log.textContent?.match(/▸ npm install/g)).toHaveLength(1);
        expect(log.textContent).toContain("added 91 packages");
        expect(log.textContent).not.toContain("#18");

        fireEvent.click(screen.getByRole("switch"));
        expect(log.textContent).toContain("Build b0a05f4ae7492 queued.");
        expect(log.textContent).toContain("#19 copy /Caddyfile");
        expect(screen.getByRole("button", { name: "Copy Deployment ID" })).toBeTruthy();
    });
});
