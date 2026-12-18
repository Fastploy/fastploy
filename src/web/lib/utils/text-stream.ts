import { problemResponseSchema } from "@/shared/api/problem";

/** Owns a fetch and its reader through connection, cancellation, and release. */
export class TextStream {
    private controller: AbortController | undefined;
    private reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    private wakeRetry: (() => void) | undefined;
    private receivedData = false;
    /** Set by `restart`, so the attempt it drops is tried again at once rather than after the wait. */
    private retryAtOnce = false;
    stopped = false;

    async follow(connect: () => Promise<void>, onDisconnect: (retrying: boolean, error?: unknown) => void) {
        let failures = 0;
        while (!this.stopped) {
            this.receivedData = false;
            let failure: unknown;
            try {
                await connect();
            } catch (error) {
                failure = error;
            }
            if (this.stopped) return;
            const retrying = !(failure instanceof StreamRequestError && !failure.retryable);
            onDisconnect(retrying, failure);
            if (!retrying) return;
            if (this.receivedData) failures = 0;
            if (this.retryAtOnce) {
                this.retryAtOnce = false;
                continue;
            }
            await this.waitToRetry(Math.min(10_000, 1_000 * 2 ** Math.min(failures++, 4)));
        }
    }

    private waitToRetry(delay: number) {
        return new Promise<void>((resolve) => {
            const timer = setTimeout(wake, delay);
            const stream = this;
            function wake() {
                clearTimeout(timer);
                window.removeEventListener("online", wake);
                stream.wakeRetry = undefined;
                resolve();
            }
            this.wakeRetry = wake;
            window.addEventListener("online", wake, { once: true });
        });
    }

    retryNow() {
        this.wakeRetry?.();
    }

    /**
     * Drops the attempt in progress, a request still waiting for its answer or a stream gone quiet, and connects again
     * at once; while it waits to retry, it retries now.
     */
    restart() {
        if (this.stopped) return;
        if (this.wakeRetry) {
            this.retryNow();
            return;
        }
        this.retryAtOnce = true;
        if (this.reader) void this.reader.cancel().catch(() => undefined);
        else this.controller?.abort();
    }

    async connect(url: string, init: RequestInit): Promise<boolean> {
        // React may discard an effect before its first connection starts.
        await Promise.resolve();
        if (this.stopped) return false;
        const controller = new AbortController();
        this.controller = controller;
        try {
            const response = await fetch(url, { ...init, signal: controller.signal });
            if (this.stopped) {
                await response.body?.cancel().catch(() => undefined);
                return false;
            }
            if (!response.ok) throw new StreamRequestError(await failureMessage(response), response.status);
            if (!response.body) throw new Error("The stream returned no data.");
            this.reader = response.body.getReader();
            return true;
        } catch (error) {
            if (this.stopped) return false;
            throw error;
        } finally {
            this.controller = undefined;
        }
    }

    async *chunks() {
        const reader = this.reader;
        if (!reader) return;
        const decoder = new TextDecoder();
        try {
            while (!this.stopped) {
                const { value, done } = await reader.read();
                if (this.stopped) return;
                const text = decoder.decode(value, { stream: !done });
                if (text) {
                    this.receivedData = true;
                    yield text;
                }
                if (done) return;
            }
        } catch (error) {
            if (!this.stopped) throw error;
        } finally {
            await reader.cancel().catch(() => undefined);
            reader.releaseLock();
            if (this.reader === reader) this.reader = undefined;
        }
    }

    stop() {
        if (this.stopped) return;
        this.stopped = true;
        this.retryNow();
        if (this.reader) {
            // Cancelling the body also cancels fetch; aborting both races the pending read.
            void this.reader.cancel().catch(() => undefined);
        } else {
            this.controller?.abort();
        }
    }
}

/** What a refused stream says: a problem's detail or title, or its plain text. */
async function failureMessage(response: Response) {
    const text = await response.text();
    if (!response.headers.get("content-type")?.includes("application/problem+json"))
        return text || "Unable to connect to the stream.";
    const problem = problemResponseSchema.safeParse(JSON.parse(text));
    return problem.success ? (problem.data.detail ?? problem.data.title) : "Unable to connect to the stream.";
}

class StreamRequestError extends Error {
    readonly retryable: boolean;

    constructor(message: string, status: number) {
        super(message);
        this.retryable = status >= 500 || status === 408 || status === 429;
    }
}
