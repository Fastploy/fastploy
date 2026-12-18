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

function chart(rows: ReturnType<typeof cpu>) {
    return render(
        <MonitoringChart
            rows={rows}
            series={series}
            format={share}
            domain={[AT - MINUTE, AT + 10 * MINUTE]}
            stepMs={MINUTE}
            maxValue={100}
            threshold={{ value: 80, label: "Alert at 80%" }}
            joined
        />,
    );
}

const axis = (container: HTMLElement) =>
    [...container.querySelectorAll(".recharts-yAxis-tick-labels text")].map((tick) => tick.textContent);

it("draws an idle Server's CPU on an axis of its own, where an axis to 100% would hide it", () => {
    const { container } = chart(cpu([0.3, 0.5, 0.4]));
    expect(axis(container)).toEqual(["0%", "0.5%", "1%"]);
    expect(container.querySelector(".recharts-line-curve")?.getAttribute("d")).toBeTruthy();
});

it("keeps the axis at 100% once the CPU reaches a fifth of it", () => {
    const { container } = chart(cpu([20, 45, 30]));
    expect(axis(container)).toEqual(["0%", "50%", "100%"]);
});

it("draws a Server's only reading as a dot, which a line can't draw", () => {
    const { container } = chart(cpu([null, 12, null]));
    expect(container.querySelectorAll(".recharts-line-dots circle")).toHaveLength(1);
});
