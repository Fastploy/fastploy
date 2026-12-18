import { cleanup, render } from "@testing-library/react";
import { cloneElement, type ReactElement } from "react";

vi.mock("recharts", async (importOriginal) => ({
    ...(await importOriginal<typeof import("recharts")>()),
    ResponsiveContainer: ({ children }: { children: ReactElement<{ width?: number; height?: number }> }) =>
        cloneElement(children, { width: 600, height: 260 }),
}));

import MonitoringChart from "./monitoring-chart";

afterEach(cleanup);

const MINUTE = 60_000;
const AT = Date.parse("2026-12-17T10:00:00Z");
const share = (value: number) => `${value}%`;
const cpu = (values: (number | null)[]) => values.map((value, index) => ({ at: AT + index * MINUTE, cpu: value }));
const series = [{ key: "cpu", label: "eu-server-1", color: "var(--chart-1)" }];

const LEVEL = { value: 80, label: "Alert at 80%" };

/** A chart with the Alert level, or without one (null), as a member's or a measure without a rule draws. */
function chart(rows: ReturnType<typeof cpu>, threshold: typeof LEVEL | null = LEVEL) {
    return render(
        <MonitoringChart
            rows={rows}
            series={series}
            format={share}
            domain={[AT - MINUTE, AT + 10 * MINUTE]}
            stepMs={MINUTE}
            maxValue={100}
            threshold={threshold ?? undefined}
            joined
        />,
    );
}

const axis = (container: HTMLElement) =>
    [...container.querySelectorAll(".recharts-yAxis-tick-labels text")].map((tick) => tick.textContent);

it("draws an idle Server's CPU on an axis of its own with no Alert level, where 100% would hide it", () => {
    const { container } = chart(cpu([0.3, 0.5, 0.4]), null);
    expect(axis(container)).toEqual(["0%", "0.5%", "1%"]);
    expect(container.querySelector(".recharts-line-curve")?.getAttribute("d")).toBeTruthy();
});

it("reaches the Alert level over a quiet range, so the level the legend names has its line", () => {
    const { container } = chart(cpu([0.3, 0.5, 0.4]));
    expect(axis(container)).toEqual(["0%", "50%", "100%"]);
    expect(container.querySelector(".recharts-reference-line")).toBeTruthy();
    expect(container.textContent).toContain("Alert at 80%");
});

it("keeps the axis at 100% once the CPU reaches a fifth of it", () => {
    const { container } = chart(cpu([20, 45, 30]));
    expect(axis(container)).toEqual(["0%", "50%", "100%"]);
});

it("draws a Server's only reading as a dot, which a line can't draw", () => {
    const { container } = chart(cpu([null, 12, null]));
    expect(container.querySelectorAll(".recharts-line-dots circle")).toHaveLength(1);
});
