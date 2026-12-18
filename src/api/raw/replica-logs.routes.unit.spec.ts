const accessMocks = vi.hoisted(() => ({ recheck: vi.fn(), canRead: vi.fn(), ensureReadApp: vi.fn() }));
const runtimeMocks = vi.hoisted(() => ({ target: vi.fn(), logs: vi.fn(), logText: vi.fn() }));
const dbMocks = vi.hoisted(() => ({ findUnique: vi.fn() }));

vi.mock("@/server/runtime/runtime-client", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@/server/runtime/runtime-client")>()),
    default: runtimeMocks,
}));
vi.mock("@/server/adapters/db.client", () => ({
    default: { client: { replica: { findUnique: dbMocks.findUnique } } },
}));
vi.mock("@/server/utils/shared-authorization.utils", () => ({ ensureReadApp: accessMocks.ensureReadApp }));
vi.mock("@/server/auth/user-session.service", () => ({ default: { getFromHeaders: accessMocks.recheck } }));
vi.mock("@/shared/utils/role.utils", () => ({ UserGroupUtils: { sessionHasReadAccessForApp: accessMocks.canRead } }));

import { ApiNotFoundException } from "@/shared/model/service.exception.model";
import { runRoute } from "./raw-test.utils";
import { replicaLogsRoute } from "./replica-logs.routes";

const session = {
    userId: "user-1",
    email: "user@example.com",
    organizationId: "org-1",
    organizationRole: "member",
    platformRole: undefined,
};
const target = { replicaId: "r-web1", appId: "app", environmentId: "env", serverId: "server-1" };
const entry = (time: string, log: string) => ({ time, stream: "stdout" as const, log });

const POST = (body: object) =>
    runRoute(replicaLogsRoute, session, {
        request: new Request("http://fastploy.test/api/replica-logs", { method: "POST", body: JSON.stringify(body) }),
        body: { linesCount: 100, ...body },
    });

function scriptedLogs() {
    const queue: ReturnType<typeof entry>[] = [];
    let wake: (() => void) | undefined;
    let ended = false;
    let signal: AbortSignal | undefined;
    runtimeMocks.logs.mockImplementation(async function* (_target, query: { signal?: AbortSignal }) {
        signal = query.signal;
        while (!ended && !signal?.aborted) {
            const next = queue.shift();
            if (next) {
                yield next;
                continue;
            }
            await new Promise<void>((resolve) => {
                wake = resolve;
                signal?.addEventListener("abort", () => resolve(), { once: true });
            });
        }
    });
    return {
        push: (item: ReturnType<typeof entry>) => {
            queue.push(item);
            wake?.();
        },
        end: () => {
            ended = true;
            wake?.();
        },
        aborted: () => signal?.aborted ?? false,
    };
}

async function readAll(response: Response) {
    const reader = response.body?.getReader();
    if (!reader) throw new Error("No stream");
    const decoder = new TextDecoder();
    let text = "";
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) text += decoder.decode(chunk.value);
    return [...text.matchAll(/^data: (.*)$/gm)].map(([, json]) => JSON.parse(json ?? "") as string).join("");
}

describe("replica logs route", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        runtimeMocks.target.mockResolvedValue(target);
        dbMocks.findUnique.mockResolvedValue({ phase: "RUNNING", restarts: 0, lastExitCode: null });
    });
    afterEach(() => vi.useRealTimers());

    it("answers at once, then follows a Replica's log from its Server, each line its time and text, with heartbeats while it is quiet", async () => {
        vi.useFakeTimers();
        const logs = scriptedLogs();
        const response = await POST({ replicaId: "r-web1" });
        expect(response.headers.get("content-type")).toContain("text/event-stream");
        expect(accessMocks.ensureReadApp).toHaveBeenCalledWith(expect.anything(), "app");
        const reader = response.body?.getReader();
        if (!reader) throw new Error("No stream");
        const decoder = new TextDecoder();
        expect(decoder.decode((await reader.read()).value)).toBe(": connected\n\n");
        logs.push(entry("2026-12-06T08:00:00Z", "listening on 80 ☃"));
        expect(decoder.decode((await reader.read()).value)).toBe(
            `data: ${JSON.stringify("2026-12-06T08:00:00Z listening on 80 ☃\n")}\n\n`,
        );
        await vi.advanceTimersByTimeAsync(15_000);
        expect(decoder.decode((await reader.read()).value)).toBe(": heartbeat\n\n");
        expect(runtimeMocks.logs).toHaveBeenCalledWith(target, expect.objectContaining({ tail: 100, follow: true }));
        await reader.cancel();
        expect(logs.aborted()).toBe(true);
        expect(vi.getTimerCount()).toBe(0);
    });

    it("resumes after the time a reconnecting viewer has, without the tail", async () => {
        const logs = scriptedLogs();
        logs.end();
        await readAll(await POST({ replicaId: "r-web1", sinceTime: "2026-12-06T08:00:00Z" }));
        expect(runtimeMocks.logs).toHaveBeenCalledWith(
            target,
            expect.objectContaining({ tail: undefined, since: "2026-12-06T08:00:00Z" }),
        );
        expect(dbMocks.findUnique).not.toHaveBeenCalled();
    });

    it("asks for a Replica and answers not found for one it cannot see", async () => {
        expect((await POST({})).status).toBe(400);
        runtimeMocks.target.mockRejectedValueOnce(new ApiNotFoundException("Replica not found."));
        expect((await POST({ replicaId: "r-other" })).status).toBe(404);
        expect(runtimeMocks.logs).not.toHaveBeenCalled();
    });

    it("shows why a crashing Replica stopped and what its last run printed, then follows it", async () => {
        dbMocks.findUnique.mockResolvedValue({
            phase: "BACKOFF",
            restarts: 4,
            lastExitCode: 137,
            lastExitSignal: "SIGKILL",
            lastExitOomKilled: true,
            lastExitOutput: "kept tail",
        });
        runtimeMocks.logText.mockResolvedValue("2026-12-06T07:59:00Z out of memory\n");
        const logs = scriptedLogs();
        logs.end();
        const received = await readAll(await POST({ replicaId: "r-web1" }));
        expect(received).toContain(
            "Replica r-web1 exited with code 137 (killed for using more memory than its limit) after 4 restarts and keeps restarting",
        );
        expect(received).toContain("out of memory");
        expect(runtimeMocks.logText).toHaveBeenCalledWith(target, { previous: true, tail: 100 });
    });

    it("says the logs stopped when the Server goes away", async () => {
        vi.spyOn(console, "error").mockImplementation(() => undefined);
        runtimeMocks.logs.mockImplementation(async function* () {
            yield entry("2026-12-06T08:00:00Z", "one");
            throw new Error("The Server of this Replica cannot be reached right now.");
        });
        const received = await readAll(await POST({ replicaId: "r-web1" }));
        expect(received).toBe(
            "2026-12-06T08:00:00Z one\n[Fastploy] The logs stopped: The Server of this Replica cannot be reached right now.\n",
        );
    });

    it("ends the log stream once the viewer can no longer read the App", async () => {
        vi.useFakeTimers();
        const logs = scriptedLogs();
        accessMocks.recheck.mockResolvedValue({ userId: "user-1", organizationId: "org-1" });
        accessMocks.canRead.mockReturnValue(false);
        const response = await POST({ replicaId: "r-web1" });
        const reader = response.body?.getReader();
        await vi.advanceTimersByTimeAsync(30_000);
        if (!reader) throw new Error("No stream");
        while (!(await reader.read()).done);
        expect(accessMocks.canRead).toHaveBeenCalledWith({ userId: "user-1", organizationId: "org-1" }, "app");
        expect(logs.aborted()).toBe(true);
        expect(vi.getTimerCount()).toBe(0);
    });
});
