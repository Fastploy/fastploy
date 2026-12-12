const mocks = vi.hoisted(() => ({
    queryRaw: vi.fn(),
    upsertHeartbeat: vi.fn(),
    deleteHeartbeats: vi.fn(),
    overdueJobs: vi.fn(),
    allJobs: vi.fn(),
    scheduleJob: vi.fn(),
    cancelJob: vi.fn(),
    markAlive: vi.fn(),
    probeGateway: vi.fn(),
    statfs: vi.fn(),
}));
vi.mock("node:fs/promises", async (original) => ({
    ...(await original<typeof import("node:fs/promises")>()),
    statfs: mocks.statfs,
}));
vi.mock("@/server/compute/compute-gateway.utils", () => ({ probeGateway: mocks.probeGateway }));
vi.mock("../liveness", () => ({ markAlive: mocks.markAlive }));
vi.mock("@/server/adapters/db.client", () => ({
    default: {
        client: {
            $queryRaw: mocks.queryRaw,
            workerHeartbeat: { upsert: mocks.upsertHeartbeat, deleteMany: mocks.deleteHeartbeats },
        },
    },
}));
vi.mock("./schedule.service", () => ({
    default: {
        overdueJobs: mocks.overdueJobs,
        getAllJobs: mocks.allJobs,
        scheduleJob: mocks.scheduleJob,
        cancelJob: mocks.cancelJob,
    },
}));

import controlPlaneHealthService from "./control-plane-health.service";

const start = Date.parse("2026-10-13T00:00:00Z");
const minutes = (count: number) => start + count * 60_000;

describe("ControlPlaneHealthService", () => {
    let fetch: ReturnType<typeof vi.fn>;
    let exit: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
        vi.clearAllMocks();
        vi.useFakeTimers({ now: start, toFake: ["Date"] });
        vi.spyOn(console, "error").mockImplementation(() => undefined);
        vi.spyOn(console, "warn").mockImplementation(() => undefined);
        exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
        fetch = vi.fn().mockResolvedValue(new Response("OK"));
        vi.stubGlobal("fetch", fetch);
        vi.stubEnv("FP_DEAD_MAN_URL", "https://hc-ping.com/check-1");
        vi.stubEnv("NODE_ENV", "production");
        vi.stubEnv("PUBLIC_URL", "");
        mocks.statfs.mockResolvedValue({ bavail: 60, blocks: 100 });
        mocks.queryRaw.mockResolvedValue([{ "?column?": 1 }]);
        mocks.overdueJobs.mockReturnValue([]);
        mocks.allJobs.mockReturnValue(["compute-maintenance", "worker-heartbeat"]);
        // Starts the health clock at `start`.
        controlPlaneHealthService.configure();
    });
    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllGlobals();
        vi.unstubAllEnvs();
        vi.restoreAllMocks();
    });

    it("schedules the minute's check and the heartbeat every 15 seconds", () => {
        expect(mocks.cancelJob).toHaveBeenCalledWith("control-plane-heartbeat");
        expect(mocks.scheduleJob).toHaveBeenCalledWith("control-plane-heartbeat", "* * * * *", expect.any(Function));
        expect(mocks.scheduleJob).toHaveBeenCalledWith("worker-heartbeat", "*/15 * * * * *", expect.any(Function));
    });

    it("writes the worker's heartbeat row, with its schedules, and forgets workers gone for a day", async () => {
        mocks.overdueJobs.mockReturnValue(["compute-maintenance"]);
        const now = new Date(minutes(1));

        await controlPlaneHealthService.writeHeartbeat(now);

        const beat = {
            beatAt: now,
            version: expect.any(String),
            schedules: { scheduled: ["compute-maintenance", "worker-heartbeat"], overdue: ["compute-maintenance"] },
            listenReconnects: 0,
            gatewayUnreachableSince: null,
        };
        expect(mocks.upsertHeartbeat).toHaveBeenCalledWith({
            where: { id: expect.any(String) },
            create: { id: expect.any(String), startedAt: expect.any(Date), ...beat },
            update: beat,
        });
        expect(mocks.deleteHeartbeats).toHaveBeenCalledWith({
            where: { beatAt: { lt: new Date(minutes(1) - 24 * 60 * 60_000) } },
        });
        // The container's health check reads that the worker is alive once the row is written.
        expect(mocks.markAlive).toHaveBeenCalledOnce();
        expect(mocks.markAlive.mock.invocationCallOrder[0]).toBeGreaterThan(
            mocks.upsertHeartbeat.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
        );
    });

    it("records since when the API's Agent gateway has not answered, and stops being alive past two minutes", async () => {
        const now = new Date(minutes(10));
        mocks.probeGateway.mockResolvedValueOnce(new Date(minutes(9)));
        await controlPlaneHealthService.writeHeartbeat(now);
        expect(mocks.upsertHeartbeat.mock.lastCall?.[0].update.gatewayUnreachableSince).toEqual(new Date(minutes(9)));
        // A minute is a restart of the API: still alive.
        expect(mocks.markAlive).toHaveBeenCalledOnce();

        mocks.probeGateway.mockResolvedValueOnce(new Date(minutes(7)));
        await controlPlaneHealthService.writeHeartbeat(now);
        expect(mocks.markAlive).toHaveBeenCalledOnce();
    });

    it("counts a gateway away for over two minutes as a problem, so the worker starts afresh after ten", async () => {
        const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
        mocks.probeGateway.mockResolvedValue(new Date(Date.now() - 3 * 60_000));

        await controlPlaneHealthService.beat(minutes(1));

        expect(fetch).not.toHaveBeenCalled();
        expect(error).toHaveBeenCalledWith("[Health] Control plane unhealthy for 60 s: gateway.");
        mocks.probeGateway.mockResolvedValue(undefined);
    });

    it("pings the dead-man URL when every check passes", async () => {
        await controlPlaneHealthService.beat(minutes(1));

        expect(fetch).toHaveBeenCalledWith("https://hc-ping.com/check-1", {
            method: "POST",
            signal: expect.any(AbortSignal),
        });
    });

    it("reports a failing WAL archive to the dead-man check's /fail path, which pages at once", async () => {
        mocks.queryRaw.mockImplementation(async (strings: TemplateStringsArray) =>
            strings.join("").includes("pg_stat_archiver")
                ? [{ failing: true, wal: "000000010000000000000042" }]
                : [{ "?column?": 1 }],
        );

        await controlPlaneHealthService.beat(minutes(1));

        expect(fetch).toHaveBeenCalledWith("https://hc-ping.com/check-1/fail", {
            method: "POST",
            signal: expect.any(AbortSignal),
            body: "PostgreSQL cannot archive its WAL (000000010000000000000042): the control-plane backup stopped at the last archived file.",
        });
        // It is no reason to restart the worker.
        await controlPlaneHealthService.beat(minutes(12));
        expect(exit).not.toHaveBeenCalled();
    });

    it("pages when the host's disk is over nine tenths full, and pings as healthy when it cannot be read", async () => {
        mocks.statfs.mockResolvedValueOnce({ bavail: 8, blocks: 100 });
        await controlPlaneHealthService.beat(minutes(1));
        expect(fetch).toHaveBeenLastCalledWith("https://hc-ping.com/check-1/fail", {
            method: "POST",
            signal: expect.any(AbortSignal),
            body: "The control plane's disk is 92% full: the database, its WAL and the stored logs share it.",
        });

        mocks.statfs.mockRejectedValueOnce(new Error("ENOENT"));
        await controlPlaneHealthService.beat(minutes(2));
        expect(fetch).toHaveBeenLastCalledWith("https://hc-ping.com/check-1", {
            method: "POST",
            signal: expect.any(AbortSignal),
        });
    });

    it("pages once the public address has not reached Fastploy for three minutes in a row", async () => {
        vi.stubEnv("PUBLIC_URL", "https://app.example.com/");
        const fastploy = () => new Response("OK", { headers: { "X-Request-Id": "request-1" } });
        const deadMan = (call: unknown[]) => String(call[0]).startsWith("https://hc-ping.com");
        // Each minute asks the public address first, then pings the dead-man check.
        const minute = (publicAnswer: Response | Error) =>
            publicAnswer instanceof Error
                ? fetch.mockRejectedValueOnce(publicAnswer).mockResolvedValueOnce(new Response("OK"))
                : fetch.mockResolvedValueOnce(publicAnswer).mockResolvedValueOnce(new Response("OK"));
        minute(new Error("tunnel down"));
        minute(new Error("tunnel down"));

        await controlPlaneHealthService.beat(minutes(1));
        await controlPlaneHealthService.beat(minutes(2));
        expect(fetch.mock.calls.filter(deadMan).map(([url]) => url)).toEqual([
            "https://hc-ping.com/check-1",
            "https://hc-ping.com/check-1",
        ]);
        expect(fetch).toHaveBeenCalledWith("https://app.example.com/api/health", { signal: expect.any(AbortSignal) });

        // Cloudflare's own error page answers without Fastploy's request ID.
        minute(new Response("Bad gateway", { status: 502 }));
        await controlPlaneHealthService.beat(minutes(3));
        expect(fetch.mock.calls.filter(deadMan).at(-1)).toEqual([
            "https://hc-ping.com/check-1/fail",
            {
                method: "POST",
                signal: expect.any(AbortSignal),
                body: "https://app.example.com has not reached Fastploy from the internet for 3 minutes: check Cloudflare and the tunnel.",
            },
        ]);

        minute(fastploy());
        await controlPlaneHealthService.beat(minutes(4));
        expect(fetch.mock.calls.filter(deadMan).at(-1)?.[0]).toBe("https://hc-ping.com/check-1");
    });

    it("pings as healthy when the archive's state cannot be read", async () => {
        mocks.queryRaw.mockImplementation(async (strings: TemplateStringsArray) => {
            if (strings.join("").includes("pg_stat_archiver")) throw new Error("permission denied");
            return [{ "?column?": 1 }];
        });

        await controlPlaneHealthService.beat(minutes(1));

        expect(fetch).toHaveBeenCalledWith("https://hc-ping.com/check-1", {
            method: "POST",
            signal: expect.any(AbortSignal),
        });
        expect(console.error).toHaveBeenCalledWith(
            "[Health] The WAL archive's state could not be read.",
            expect.any(Error),
        );
    });

    it("pings nothing when no dead-man URL is set, and survives a dead-man URL that fails", async () => {
        vi.stubEnv("FP_DEAD_MAN_URL", "");
        await controlPlaneHealthService.beat(minutes(1));
        expect(fetch).not.toHaveBeenCalled();

        vi.stubEnv("FP_DEAD_MAN_URL", "https://hc-ping.com/check-1");
        fetch.mockResolvedValueOnce(new Response("nope", { status: 404 })).mockRejectedValueOnce(new Error("offline"));
        await controlPlaneHealthService.beat(minutes(2));
        await controlPlaneHealthService.beat(minutes(3));
        expect(console.warn).toHaveBeenCalledTimes(2);
    });

    it("is unhealthy with a database that errors", async () => {
        mocks.queryRaw.mockRejectedValueOnce(new Error("connection refused"));

        await controlPlaneHealthService.beat(minutes(1));

        expect(console.error).toHaveBeenCalledWith("[Health] Control plane unhealthy for 60 s: database.");
    });

    it("exits after 10 unhealthy minutes, while a cron job is past its time limit", async () => {
        mocks.overdueJobs.mockReturnValue(["compute-maintenance"]);

        await controlPlaneHealthService.beat(minutes(10));
        expect(console.error).toHaveBeenCalledWith("[Health] Jobs past their time limit: compute-maintenance.");
        expect(exit).not.toHaveBeenCalled();
        await controlPlaneHealthService.beat(minutes(11));
        expect(exit).toHaveBeenCalledWith(1);
    });

    it("never exits outside production", async () => {
        vi.stubEnv("NODE_ENV", "development");
        mocks.overdueJobs.mockReturnValue(["compute-maintenance"]);

        await controlPlaneHealthService.beat(minutes(30));

        expect(exit).not.toHaveBeenCalled();
    });
});
