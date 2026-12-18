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
    { key: "used", label: "Used", color: "var(--chart-2)" },
    { key: "peak", label: "Peak", color: "var(--chart-1)" },
];
const format = (value: number) => `${value} u`;

it("draws a line per series with an Alert level and a Deployment marker per result", () => {
    const { container } = render(
        <MetricChart
            points={points}
            series={series}
            format={format}
            domain={[AT, AT + 3 * MINUTE]}
            stepMs={MINUTE}
            threshold={{ value: 4, label: "Alert at 90%" }}
            markers={[
                { at: AT + MINUTE, label: "Deployed abc1234", result: "succeeded" },
                { at: AT + 2 * MINUTE, label: "Deployed def5678", result: "failed" },
            ]}
        />,
    );
    expect(container.querySelectorAll(".recharts-area")).toHaveLength(2);
    expect(container.querySelectorAll(".recharts-reference-line")).toHaveLength(3);
    expect(screen.getByText("Alert at 90%")).toBeTruthy();
    const dots = [...container.querySelectorAll(".recharts-reference-line circle")];
    expect(dots.map((dot) => dot.getAttribute("fill"))).toEqual(["var(--ink-3)", "var(--danger)"]);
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
    // The range starts at 09:00 UTC, which is 14:30 in Kolkata.
    expect(ticks[0]?.textContent).toBe("14:30");
    const values = [...container.querySelectorAll(".recharts-yAxis-tick-labels text")];
    expect(values.map((tick) => tick.textContent)).toEqual(["0 cores", "2 cores", "4 cores"]);
});

it("reaches the Alert level of a quiet series, so the level the legend names has its line", () => {
    const { container } = render(
        <MetricChart
            points={points.map(({ at }) => ({ at, cpu: 0.002 }))}
            series={[{ key: "cpu", label: "CPU", color: "var(--chart-1)" }]}
            format={(value) => `${value} cores`}
            domain={[AT, AT + 3 * MINUTE]}
            stepMs={MINUTE}
            threshold={{ value: 2, label: "Alert at 90%" }}
        />,
    );
    const values = [...container.querySelectorAll(".recharts-yAxis-tick-labels text")];
    expect(values.map((tick) => tick.textContent)).toEqual(["0 cores", "1.5 cores", "3 cores"]);
    expect(screen.getByText("Alert at 90%")).toBeTruthy();
});

it("draws the Alert level on an axis that ends at 100%, however quiet the series", () => {
    const { container } = render(
        <MetricChart
            points={points.map(({ at }) => ({ at, cpu: 0.4 }))}
            series={[{ key: "cpu", label: "CPU", color: "var(--chart-1)" }]}
            format={(value) => `${value}%`}
            domain={[AT, AT + 3 * MINUTE]}
            stepMs={MINUTE}
            maxValue={100}
            threshold={{ value: 90, label: "Alert at 90%" }}
        />,
    );
    const values = [...container.querySelectorAll(".recharts-yAxis-tick-labels text")];
    expect(values.map((tick) => tick.textContent)).toEqual(["0%", "50%", "100%"]);
    expect(container.querySelector(".recharts-reference-line")).toBeTruthy();
    expect(screen.getByText("Alert at 90%")).toBeTruthy();
});

it("turns the part of a line past the Alert level the warn colour", () => {
    const { container } = render(
        <MetricChart
            points={points}
            series={[series[1]]}
            format={format}
            domain={[AT, AT + 3 * MINUTE]}
            stepMs={MINUTE}
            maxValue={4}
            threshold={{ value: 2.5, label: "Alert at 90%" }}
        />,
    );
    const stops = [...container.querySelectorAll("linearGradient stop")];
    expect(stops.map((stop) => (stop as SVGStopElement).style.stopColor)).toEqual(["var(--warn)", "var(--chart-1)"]);
    expect(container.querySelector(".recharts-area-curve")?.getAttribute("stroke")).toMatch(/^url\(#over/);
});

it("puts five times under the plot, the first and last flush with its edges", () => {
    const { container } = render(
        <MetricChart points={points} series={series} format={format} domain={[AT, AT + 4 * MINUTE]} stepMs={MINUTE} />,
    );
    const ticks = [...container.querySelectorAll(".recharts-xAxis-tick-labels text")];
    expect(ticks).toHaveLength(5);
    expect(ticks.map((tick) => tick.getAttribute("text-anchor"))).toEqual([
        "start",
        "middle",
        "middle",
        "middle",
        "end",
    ]);
});

it("draws a dot for a reading no line reaches, such as the only one of the range", () => {
    const { container } = render(
        <MetricChart
            points={[{ at: AT, used: 1 }]}
            series={[series[0]]}
            format={(value) => `${value} used`}
            domain={[AT - MINUTE, AT + MINUTE]}
            stepMs={MINUTE}
        />,
    );
    expect(container.querySelectorAll(".recharts-area-dots circle")).toHaveLength(1);
});

describe("MetricTooltip", () => {
    const props = { format, series, stepMs: MINUTE };

    it("shows the time, each series' value from the highest, and Deployments that started in the interval", () => {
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
                    { at: AT + 30_000, label: "Deployed abc1234", result: "failed" },
                    { at: AT + MINUTE, label: "Deployed later", result: "succeeded" },
                ]}
            />,
        );
        expect(screen.getByText("23 Oct 2026, 10:00 UTC")).toBeTruthy();
        expect(screen.getByText("Used")).toBeTruthy();
        expect(screen.getByText("1 u")).toBeTruthy();
        expect(screen.queryByText("Peak")).toBeNull();
        expect(screen.getByText("Deployed abc1234")).toBeTruthy();
        expect(screen.getByText("Failed")).toBeTruthy();
        expect(screen.queryByText("Deployed later")).toBeNull();
    });

    it("says a value is past the Alert rule", () => {
        render(
            <MetricTooltip
                {...props}
                active
                label={AT}
                payload={[
                    { dataKey: "used", value: 1 },
                    { dataKey: "peak", value: 3 },
                ]}
                markers={[]}
                threshold={{ value: 2.5, label: "Alert at 90%" }}
            />,
        );
        expect(screen.getAllByText(/ u$/).map((value) => value.textContent)).toEqual(["3 u", "1 u"]);
        expect(screen.getByText("Past the rule: 90%")).toBeTruthy();
    });

    it("shows nothing while not hovering", () => {
        const { container } = render(<MetricTooltip {...props} active={false} label={AT} payload={[]} markers={[]} />);
        expect(container.innerHTML).toBe("");
        cleanup();
        const empty = render(<MetricTooltip {...props} active label={AT} payload={[]} markers={[]} />);
        expect(empty.container.innerHTML).toBe("");
    });
});
