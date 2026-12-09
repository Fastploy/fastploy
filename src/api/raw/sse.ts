/** The headers of a Server-Sent Events answer: kept open, never compressed, cached or transformed by a proxy. */
export const SSE_HEADERS = {
    Connection: "keep-alive",
    "Content-Encoding": "none",
    "Cache-Control": "no-cache, no-transform",
    "Content-Type": "text/event-stream; charset=utf-8",
};
