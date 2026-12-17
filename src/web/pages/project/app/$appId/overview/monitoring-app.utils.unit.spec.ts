import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import type { AppMetricPoint } from "@/shared/model/metrics.model";
import { splitUnit, usagePoints } from "./monitoring-app.utils";

it("sets a reading's unit apart from its number", () => {
    expect(["312 MB", "42/s", "18%", "<0.1%", "1.2K/s", "0.12 CPU", "—"].map(splitUnit)).toEqual([
        { value: "312", unit: "MB" },
        { value: "42", unit: "/s" },
        { value: "18", unit: "%" },
        { value: "<0.1", unit: "%" },
        { value: "1.2K", unit: "/s" },
        { value: "0.12", unit: "CPU" },
        { value: "—" },
    ]);
    expect(splitUnit(undefined)).toEqual({});
});

it("shares CPU out of every Replica's limit, and 5xx out of the requests, as the usage Alerts judge them", () => {
    const point = (overrides: Partial<AppMetricPoint>) =>
        ({
            at: 0,
            cpuCores: 0.45,
            replicas: 3,
            requestsPerSecond: 20,
            responses5xxPerSecond: 1,
            ...overrides,
        }) as AppMetricPoint;
    const app = (cpuLimit: number | null) => ({ cpuLimit }) as AppExtendedModel;
    const [three, none, quiet, unmeasured] = usagePoints(
        [
            point({}),
            point({ replicas: 0 }),
            point({ requestsPerSecond: 0, responses5xxPerSecond: 0 }),
            point({ requestsPerSecond: null, responses5xxPerSecond: null }),
        ],
        app(500),
    );
    expect(three).toMatchObject({ cpuPercent: 30, errorPercent: 5 });
    // A stopped App's last reading is judged against one Replica's limit, never divided by none.
    expect(none.cpuPercent).toBe(90);
    expect(quiet.errorPercent).toBe(0);
    expect(unmeasured.errorPercent).toBeNull();
    expect(usagePoints([point({})], app(null))[0].cpuPercent).toBeNull();
});
