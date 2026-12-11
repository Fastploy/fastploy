const mocks = vi.hoisted(() => ({ find: vi.fn(), logText: vi.fn(), server: vi.fn() }));
vi.mock("@/server/adapters/db.client", () => ({
    default: { client: { computeNode: { findUnique: mocks.server } } },
}));
vi.mock("./app-job-run.service", () => ({ default: { find: mocks.find } }));
vi.mock("@/server/runtime/runtime-client", () => ({ default: { logText: mocks.logText } }));

import { ServerOfflineException, ServiceException } from "@/shared/model/service.exception.model";
import runOutputService from "./run-output.service";

const now = new Date("2026-10-28T12:00:00Z");
const since = "2026-10-28T12:00:00Z";
const started = { id: "t1", environmentId: "env-1", serverId: "s1", startedAt: now, finishedAt: null };
const onServer = { taskId: "t1", environmentId: "env-1", serverId: "s1" };
const stored = (patch: object = {}) => ({
    run: { status: "RUNNING" },
    output: "",
    outputMissed: false,
    task: null,
    container: undefined,
    serverId: "s1",
    ...patch,
});
const ended = { run: { status: "SUCCEEDED" }, output: "2026-10-28T11:00:00Z old\n2026-10-28T12:00:02Z new" };
const connected = { lostAt: null, agentSessions: [{ id: "session" }], eventCursor: null };

beforeEach(() => {
    vi.clearAllMocks();
    mocks.logText.mockResolvedValue("2026-10-28T12:00:01Z hi\n");
    mocks.server.mockResolvedValue(connected);
});

describe("logs", () => {
    it("reads a running run's output from its Server, and an ended one's from what Fastploy kept", async () => {
        mocks.find.mockResolvedValue(stored({ task: started }));
        await expect(runOutputService.logs("web", "r1")).resolves.toBe("2026-10-28T12:00:01Z hi\n");
        expect(mocks.logText).toHaveBeenCalledWith(onServer, { tail: 5_000 });
        await runOutputService.logs("web", "r1", since);
        expect(mocks.logText).toHaveBeenLastCalledWith(onServer, { since });

        mocks.find.mockResolvedValue(stored({ ...ended, task: { ...started, finishedAt: now } }));
        await expect(runOutputService.logs("web", "r1", since)).resolves.toBe("2026-10-28T12:00:02Z new");
        mocks.find.mockResolvedValue(undefined);
        await expect(runOutputService.logs("web", "gone")).resolves.toBeUndefined();
        await expect(runOutputService.read("web", "gone")).resolves.toBeUndefined();
    });
});

describe("read", () => {
    const signal = expect.any(AbortSignal);

    it("reads a command and a scheduled run live, the first time as much as Fastploy keeps, then only what is new", async () => {
        mocks.find.mockResolvedValue(stored({ task: started }));
        const line = `2026-10-28T12:00:01Z ${"x".repeat(1_000)}\n`;
        mocks.logText.mockResolvedValue(line.repeat(1_000));
        const first = await runOutputService.read("web", "r1");
        expect(first).toMatchObject({ state: "LIVE", serverOffline: false });
        expect(first?.output.length).toBeLessThanOrEqual(512 * 1024);
        expect(first?.output.startsWith(line)).toBe(true);
        expect(mocks.logText).toHaveBeenCalledWith(onServer, { tail: 20_000, signal });

        const container = { taskId: "r2", environmentId: "env-1", serverId: "s1" };
        mocks.find.mockResolvedValue(stored({ container }));
        const next = await runOutputService.read("web", "r2", since);
        expect(next).toEqual({ state: "LIVE", serverOffline: false, output: line.repeat(1_000) });
        expect(mocks.logText).toHaveBeenLastCalledWith(container, { since, signal });
    });

    it("says a run waits to start, and whether its Server is offline", async () => {
        mocks.find.mockResolvedValue(stored({ task: { ...started, startedAt: null } }));
        await expect(runOutputService.read("web", "r1")).resolves.toEqual({
            state: "WAITING",
            serverOffline: false,
            output: "",
        });
        mocks.server.mockResolvedValue({ ...connected, agentSessions: [] });
        await expect(runOutputService.read("web", "r1")).resolves.toMatchObject({ serverOffline: true });
        mocks.find.mockResolvedValue(stored({ serverId: null }));
        await expect(runOutputService.read("web", "r1")).resolves.toMatchObject({
            state: "WAITING",
            serverOffline: false,
        });
        expect(mocks.logText).not.toHaveBeenCalled();
    });

    it("says when the Server of a run in progress cannot be reached, and passes on why it refused", async () => {
        mocks.find.mockResolvedValue(stored({ task: started }));
        mocks.logText.mockRejectedValueOnce(new ServerOfflineException("gone"));
        await expect(runOutputService.read("web", "r1", since)).resolves.toEqual({
            state: "LIVE",
            serverOffline: true,
            output: "",
        });
        mocks.logText.mockRejectedValueOnce(new ServiceException("This Server holds no such task."));
        await expect(runOutputService.read("web", "r1")).rejects.toThrow("This Server holds no such task.");
    });

    it("is over only once Fastploy kept the output of a run that ended", async () => {
        const over = { ...started, finishedAt: now };
        mocks.find.mockResolvedValue(stored({ task: over }));
        await expect(runOutputService.read("web", "r1")).resolves.toMatchObject({ state: "READING" });
        mocks.find.mockResolvedValue(stored({ run: { status: "FAILED" }, outputMissed: true }));
        await expect(runOutputService.read("web", "r1")).resolves.toMatchObject({ state: "READING" });
        mocks.find.mockResolvedValue(stored({ ...ended, task: over }));
        await expect(runOutputService.read("web", "r1", since)).resolves.toEqual({
            state: "ENDED",
            serverOffline: false,
            output: "2026-10-28T12:00:02Z new",
        });
    });
});
