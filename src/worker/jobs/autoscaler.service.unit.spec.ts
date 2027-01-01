const mocks = vi.hoisted(() => ({
    apps: vi.fn(),
    replicas: vi.fn(),
    events: vi.fn(),
    sample: vi.fn(),
    scale: vi.fn(),
    specOf: vi.fn(),
}));
vi.mock("@/server/adapters/db.client", () => ({
    default: {
        client: {
            app: { findMany: mocks.apps },
            replica: { findMany: mocks.replicas },
            appEvent: { createMany: mocks.events },
        },
    },
}));
vi.mock("@/server/metrics/usage-sampler.service", () => ({ default: { sample: mocks.sample } }));
vi.mock("@/server/runtime/rollout.service", () => ({ default: { scale: mocks.scale } }));
vi.mock("@/server/runtime/workload-desired.service", () => ({ default: { specOf: mocks.specOf } }));

import type { UsageSample } from "@/server/metrics/usage-sample.utils";
import { AUTOSCALE_PERIOD_MS, SCALE_DOWN_WINDOW_MS, UNREAD_WARNING_MS } from "@/server/runtime/autoscale.utils";
import autoscalerService from "./autoscaler.service";
import scheduleService from "./schedule.service";

const T0 = Date.parse("2026-12-08T10:00:00Z");
const tick = (index: number) => T0 + index * AUTOSCALE_PERIOD_MS;
const LONG_READY = new Date(T0 - 3_600_000);

/** An autoscaled App running `live` Replicas of rollout `r-<id>`, between 2 and 6 at a 50 % CPU target. */
const app = (id: string, live: number, computeId = "compute-1") => ({
    id,
    liveReplicas: live,
    environment: { computeId },
    rollouts: [
        {
            id: `r-${id}`,
            deploymentId: `d-${id}`,
            replicas: live,
            autoscaleMinReplicas: 2,
            autoscaleMaxReplicas: 6,
            autoscaleCpuPercent: 50,
        },
    ],
});

/** Each Replica's CPU in cores, read over the 15 seconds before `at`. */
const usage = (at: number, cpu: Record<string, number>): UsageSample => ({
    at,
    intervalSeconds: 15,
    servers: new Map(),
    apps: new Map(),
    replicaCpuCores: new Map(Object.entries(cpu)),
    volumeUsedBytes: new Map(),
});

const replicaRows = (...ids: string[]) => ids.map((id) => ({ id, ready: true, readySince: LONG_READY }));
const events = () => mocks.events.mock.calls.flatMap(([{ data }]) => data);

describe("the autoscaler", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        // One CPU reserved per Replica.
        mocks.specOf.mockResolvedValue({ resources: { cpuReservationMillis: 1000 } });
        mocks.events.mockResolvedValue({ count: 1 });
        mocks.scale.mockImplementation(async (_appId: string, replicas: number) => ({ running: replicas }));
    });

    it("runs every 15 seconds", () => {
        const scheduleJob = vi.spyOn(scheduleService, "scheduleJob").mockImplementation(() => undefined);
        autoscalerService.configure();
        expect(scheduleJob).toHaveBeenCalledWith("autoscaler", "*/15 * * * * *", expect.any(Function));
    });

    it("reads each Compute once, scales out on CPU, and tells the App's events", async () => {
        mocks.apps.mockResolvedValue([app("web", 2), app("api", 2)]);
        mocks.replicas.mockImplementation(async ({ where }: { where: { rolloutId: string } }) =>
            where.rolloutId === "r-web" ? replicaRows("w1", "w2") : replicaRows("a1", "a2"),
        );
        // web runs at 100 % of its reservation, twice its target; api at its target.
        mocks.sample.mockResolvedValue(usage(tick(1), { w1: 1, w2: 1, a1: 0.5, a2: 0.5 }));

        await autoscalerService.tick(tick(1));

        expect(mocks.sample).toHaveBeenCalledTimes(1);
        expect(mocks.sample).toHaveBeenCalledWith("compute-1", "autoscale");
        expect(mocks.scale).toHaveBeenCalledTimes(1);
        expect(mocks.scale).toHaveBeenCalledWith("web", 4, "r-web");
        expect(events()).toEqual([
            {
                appId: "web",
                reason: "SCALED_UP",
                message: "2 → 4 Replicas: CPU use was 100% of the CPU reserved, above the 50% target.",
                at: new Date(tick(1)),
            },
        ]);
    });

    it("scales a ready Compute while another Compute still waits for its CPU sample", async () => {
        const slow = Promise.withResolvers<UsageSample | undefined>();
        mocks.apps.mockResolvedValue([app("waiting", 2, "slow"), app("busy", 2, "fast")]);
        mocks.sample.mockImplementation(async (id: string) =>
            id === "slow" ? slow.promise : usage(tick(1), { a: 1, b: 1 }),
        );
        mocks.replicas.mockResolvedValue(replicaRows("a", "b"));
        const turn = autoscalerService.tick(tick(1));
        try {
            await new Promise((resolve) => setImmediate(resolve));
            expect(mocks.scale).toHaveBeenCalledWith("busy", 4, "r-busy");
        } finally {
            slow.resolve(undefined);
            await turn;
        }
    });

    it("limits decisions across Computes and finishes even if a sample fails", async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        const release = Promise.withResolvers<void>();
        mocks.apps.mockResolvedValue(Array.from({ length: 9 }, (_, i) => app(`job-${i}`, 2, `pool-${i % 3}`)));
        mocks.sample.mockRejectedValueOnce(new Error("unavailable")).mockResolvedValue(usage(tick(1), { a: 1, b: 1 }));
        mocks.replicas.mockImplementation(async () => {
            await release.promise;
            return replicaRows("a", "b");
        });
        const turn = autoscalerService.tick(tick(1));
        try {
            await new Promise((resolve) => setImmediate(resolve));
            expect(mocks.replicas).toHaveBeenCalledTimes(4);
        } finally {
            release.resolve();
            await turn;
            warn.mockRestore();
        }
        expect(mocks.sample).toHaveBeenCalledTimes(3);
        expect(mocks.replicas).toHaveBeenCalledTimes(9);
        expect(mocks.scale).toHaveBeenCalledTimes(6);
    });

    it("starts a fresh scale-in window when a rollout finishes between samples", async () => {
        const previous = app("replaced", 4);
        mocks.apps.mockResolvedValue([previous]);
        mocks.replicas.mockResolvedValue(replicaRows("a", "b", "c", "d"));
        const ticks = SCALE_DOWN_WINDOW_MS / AUTOSCALE_PERIOD_MS;
        for (let index = 1; index <= ticks + 1; index++) {
            if (index === ticks + 1)
                previous.rollouts = previous.rollouts.map((row) => ({ ...row, id: "replacement" }));
            mocks.sample.mockResolvedValueOnce(usage(tick(index), { a: 0.1, b: 0.1, c: 0.1, d: 0.1 }));
            await autoscalerService.tick(tick(index));
        }
        expect(mocks.scale).not.toHaveBeenCalled();
    });

    it("scales in only after five calm minutes, and not before it watched the App that long", async () => {
        mocks.apps.mockResolvedValue([app("calm", 4)]);
        mocks.replicas.mockResolvedValue(replicaRows("c1", "c2", "c3", "c4"));
        const calm = (at: number) => usage(at, { c1: 0.1, c2: 0.1, c3: 0.1, c4: 0.1 });
        // It first sees the App at tick 1, so it scales in once that first look left the 300-second window.
        const ticks = SCALE_DOWN_WINDOW_MS / AUTOSCALE_PERIOD_MS;
        for (let index = 1; index <= ticks; index++) {
            mocks.sample.mockResolvedValueOnce(calm(tick(index)));
            await autoscalerService.tick(tick(index));
        }
        expect(mocks.scale).not.toHaveBeenCalled();

        mocks.sample.mockResolvedValueOnce(calm(tick(ticks + 1)));
        await autoscalerService.tick(tick(ticks + 1));
        expect(mocks.scale).toHaveBeenCalledWith("calm", 2, "r-calm");
        expect(events()).toEqual([expect.objectContaining({ appId: "calm", reason: "SCALED_DOWN" })]);
    });

    it("keeps the count without a CPU reading, and says so once after a minute", async () => {
        mocks.apps.mockResolvedValue([app("quiet", 3)]);
        mocks.replicas.mockResolvedValue(replicaRows("q1", "q2", "q3"));
        mocks.sample.mockResolvedValue(undefined);

        for (let index = 1; index <= UNREAD_WARNING_MS / AUTOSCALE_PERIOD_MS + 3; index++)
            await autoscalerService.tick(tick(index));

        expect(mocks.scale).not.toHaveBeenCalled();
        expect(events()).toEqual([expect.objectContaining({ appId: "quiet", reason: "SCALE_UNREAD" })]);
    });

    it("leaves a Compute whose reading failed alone, and logs it", async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        mocks.apps.mockResolvedValue([app("far", 2, "compute-2")]);
        mocks.replicas.mockResolvedValue(replicaRows("f1", "f2"));
        mocks.sample.mockRejectedValue(new Error("gateway down"));

        await autoscalerService.tick(tick(1));

        expect(mocks.scale).not.toHaveBeenCalled();
        expect(warn).toHaveBeenCalledWith("[Autoscaler] The CPU of Compute compute-2 was not read.", expect.any(Error));
    });

    it("starts the Replicas that waited for room, and tells the wait once", async () => {
        mocks.apps.mockResolvedValue([app("big", 4)]);
        // Only three of the four run: one found no room.
        mocks.replicas.mockResolvedValue(replicaRows("b1", "b2", "b3"));
        mocks.sample.mockImplementation(async () => usage(Date.now(), { b1: 0.5, b2: 0.5, b3: 0.5 }));
        mocks.scale.mockResolvedValue({ running: 3, waiting: "No Server has 1 CPU free." });

        await autoscalerService.tick(tick(1));
        await autoscalerService.tick(tick(2));

        expect(mocks.scale).toHaveBeenNthCalledWith(1, "big", 4, "r-big");
        expect(mocks.scale).toHaveBeenNthCalledWith(2, "big", 4, "r-big");
        expect(events()).toEqual([
            expect.objectContaining({
                reason: "SCALE_WAITING",
                message: "Autoscaling runs 3 Replicas of 4 until a Server has room: No Server has 1 CPU free.",
            }),
        ]);
    });

    it("records nothing when a rollout began before the scale, and goes on with the other Apps after an error", async () => {
        const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
        mocks.apps.mockResolvedValue([app("rolling", 2), app("broken", 2)]);
        mocks.replicas.mockImplementation(async ({ where }: { where: { rolloutId: string } }) => {
            if (where.rolloutId === "r-broken") throw new Error("connection reset");
            return replicaRows("r1", "r2");
        });
        mocks.sample.mockResolvedValue(usage(tick(1), { r1: 2, r2: 2 }));
        mocks.scale.mockResolvedValue(undefined);

        await autoscalerService.tick(tick(1));

        expect(mocks.scale).toHaveBeenCalledWith("rolling", 6, "r-rolling");
        expect(events()).toEqual([]);
        expect(error).toHaveBeenCalledWith("[Autoscaler] App broken was not scaled.", expect.any(Error));
    });
});
