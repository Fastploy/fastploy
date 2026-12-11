/**
 * Waits while a viewer reads more slowly than there is to send, so what they have not read is not kept here. `freed` is
 * called from the stream's `pull`, and once it ends.
 */
export function viewerRoom() {
    let resume: (() => void) | undefined;
    return {
        wait: async (controller: ReadableStreamDefaultController<Uint8Array>) => {
            if ((controller.desiredSize ?? 1) > 0) return;
            await new Promise<void>((resolve) => {
                resume = resolve;
            });
        },
        freed: () => {
            resume?.();
            resume = undefined;
        },
    };
}

/** The headers of a Server-Sent Events answer: kept open, never compressed, cached or transformed by a proxy. */
export const SSE_HEADERS = {
    Connection: "keep-alive",
    "Content-Encoding": "none",
    "Cache-Control": "no-cache, no-transform",
    "Content-Type": "text/event-stream; charset=utf-8",
};
