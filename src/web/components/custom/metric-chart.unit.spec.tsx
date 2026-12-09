import { cleanup, render, screen } from "@testing-library/react";
import { cloneElement, type ReactElement } from "react";

vi.mock("recharts", async (importOriginal) => ({
    ...(await importOriginal<typeof import("recharts")>()),
    ResponsiveContainer: ({ children }: { children: ReactElement<{ width?: number; height?: number }> }) =>
        cloneElement(children, { width: 600, height: 200 }),
}));

import { TimeZoneContext } from "@/web/lib/hooks/use-date-format";
import MetricChart, { MetricTooltip } from "./metric-chart";

afterEach(cleanup);

const MINUTE = 60_000;
const AT = Date.parse("2026-10-23T10:00:00Z");
const points = [
    { at: AT, used: 1, peak: 2 },
    { at: AT + MINUTE, used: 2, peak: 3 },
    { at: AT + 2 * MINUTE, used: 1.5, peak: 2 },
];
const series = [
    { key: "used", label: "Used", color: "hsl(var(--chart-2))" },
    { key: "peak", label: "Peak", color: "hsl(var(--chart-1))" },
];
const format = (value: number) => `${value} u`;

it("draws a line per series with a limit and Deployment markers", () => {
    const { container } = render(
        <MetricChart
            points={points}
            series={series}
            format={format}
            domain={[AT, AT + 3 * MINUTE]}
            stepMs={MINUTE}
            limit={{ value: 4, label: "Limit" }}
            markers={[
                { at: AT + MINUTE, label: "Deployed abc1234", failed: false },
                { at: AT + 2 * MINUTE, label: "Deployed def5678", failed: true },
            ]}
        />,
    );
    expect(container.querySelectorAll(".recharts-area")).toHaveLength(2);
    expect(container.querySelectorAll(".recharts-reference-line")).toHaveLength(3);
    expect(screen.getByText("Limit")).toBeTruthy();
});

it("stacks columns for counts per interval, rounding the top of the stack", () => {
    const { container } = render(
        <MetricChart
            points={points}
            series={series}
            format={format}
            domain={[AT, AT + 3 * MINUTE]}
            stepMs={MINUTE}
            kind="stacked-bar"
            maxValue={10}
        />,
    );
    expect(container.querySelectorAll(".recharts-bar")).toHaveLength(2);
    expect(container.querySelector(".recharts-area")).toBeNull();
});

it("labels the time axis in the zone times show in, and the value axis at zero, half and a round top", () => {
    const setting = { choice: "local" as const, localZone: "Asia/Kolkata", timeZone: "Asia/Kolkata", choose: vi.fn() };
    const { container } = render(
        <TimeZoneContext value={setting}>
            <MetricChart
                points={points}
                series={series}
                format={(value) => `${value} cores`}
                domain={[AT - 60 * MINUTE, AT + 3 * MINUTE]}
                stepMs={MINUTE}
            />
        </TimeZoneContext>,
    );
    const ticks = [...container.querySelectorAll(".recharts-xAxis-tick-labels text")];
    // 10:00 UTC is 15:30 in Kolkata.
    expect(ticks.map((tick) => tick.textContent)).toContain("15:30");
    const values = [...container.querySelectorAll(".recharts-yAxis-tick-labels text")];
    expect(values.map((tick) => tick.textContent)).toEqual(["0 cores", "2 cores", "4 cores"]);
});

describe("MetricTooltip", () => {
    const props = { format, series, stepMs: MINUTE };

    it("shows the time, each series' value, and Deployments that started in the interval", () => {
        render(
            <MetricTooltip
                {...props}
                active
                label={AT}
                payload={[
                    { dataKey: "used", value: 1 },
                    { dataKey: "peak", value: null },
                ]}
                markers={[
                    { at: AT + 30_000, label: "Deployed abc1234", failed: true },
                    { at: AT + MINUTE, label: "Deployed later", failed: false },
                ]}
            />,
        );
        expect(screen.getByText("23 Oct 2026, 10:00 UTC")).toBeTruthy();
        expect(screen.getByText("Used")).toBeTruthy();
        expect(screen.getByText("1 u")).toBeTruthy();
        expect(screen.queryByText("Peak")).toBeNull();
        expect(screen.getByText("Deployed abc1234, failed")).toBeTruthy();
        expect(screen.queryByText("Deployed later")).toBeNull();
    });

    it("shows nothing while not hovering", () => {
        const { container } = render(<MetricTooltip {...props} active={false} label={AT} payload={[]} markers={[]} />);
        expect(container.innerHTML).toBe("");
        cleanup();
        const empty = render(<MetricTooltip {...props} active label={AT} payload={[]} markers={[]} />);
        expect(empty.container.innerHTML).toBe("");
    });
});
