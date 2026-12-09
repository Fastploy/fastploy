const mocks = vi.hoisted(() => ({ heartbeat: vi.fn() }));
vi.mock("../adapters/db.client", () => ({
    default: {
        client: { workerHeartbeat: { findFirst: mocks.heartbeat } },
    },
}));

import controlPlaneHealthService from "./control-plane-health.service";

const now = new Date("2026-11-24T12:00:00Z");
const beat = (secondsAgo: number, overdue: string[] = []) => ({
    beatAt: new Date(now.getTime() - secondsAgo * 1000),
    schedules: { scheduled: ["compute-maintenance"], overdue },
});

describe("ControlPlaneHealthService (the API's /api/health)", () => {
    beforeEach(() => {
        vi.resetAllMocks();
        mocks.heartbeat.mockResolvedValue(beat(10));
    });

    it("is healthy while the worker beat within a minute, reading only its heartbeat", async () => {
        expect(await controlPlaneHealthService.problems(now)).toEqual([]);
        expect(mocks.heartbeat).toHaveBeenCalledWith({ orderBy: { beatAt: "desc" } });
    });

    it("fails once no worker beat for over a minute, or none ever did", async () => {
        mocks.heartbeat.mockResolvedValueOnce(beat(61)).mockResolvedValueOnce(null);
        expect(await controlPlaneHealthService.problems(now)).toEqual(["heartbeat"]);
        expect(await controlPlaneHealthService.problems(now)).toEqual(["heartbeat"]);
    });

    it("fails once the worker has not reached the API's Agent gateway for over two minutes", async () => {
        const unreachable = (secondsAgo: number) => ({
            ...beat(5),
            gatewayUnreachableSince: new Date(now.getTime() - secondsAgo * 1000),
        });
        mocks.heartbeat.mockResolvedValueOnce(unreachable(30)).mockResolvedValueOnce(unreachable(121));
        // As while the API restarts: the worker's calls wait for it.
        expect(await controlPlaneHealthService.problems(now)).toEqual([]);
        expect(await controlPlaneHealthService.problems(now)).toEqual(["gateway"]);
    });

    it("fails while a job is past its time limit", async () => {
        mocks.heartbeat.mockResolvedValue(beat(5, ["compute-maintenance"]));
        expect(await controlPlaneHealthService.problems(now)).toEqual(["jobs"]);
    });

    it("fails a database that errors, and one that never answers, within the check deadline", async () => {
        vi.spyOn(console, "error").mockImplementation(() => undefined);
        mocks.heartbeat.mockRejectedValueOnce(new Error("connection refused"));
        expect(await controlPlaneHealthService.problems(now)).toEqual(["database"]);

        vi.useFakeTimers();
        onTestFinished(() => {
            vi.useRealTimers();
        });
        mocks.heartbeat.mockReturnValue(new Promise(() => undefined));
        const problems = controlPlaneHealthService.problems(now);
        await vi.advanceTimersByTimeAsync(10_000);
        expect(await problems).toEqual(["database"]);
    });
});
