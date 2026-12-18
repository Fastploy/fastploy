import { cleanup, fireEvent, render, screen } from "@testing-library/react";

const mocks = vi.hoisted(() => ({ chart: vi.fn(() => <div data-testid="chart" />) }));
vi.mock("./metric-chart", () => ({ default: mocks.chart }));

import { MetricChartCard, MetricRangePicker } from "./metric-chart-card";

afterEach(cleanup);

const NOW = Date.parse("2026-10-23T10:00:00Z");
const series = [{ key: "used", label: "Used", color: "var(--chart-2)" }];
const format = (value: number) => `${value}`;

it("offers every range and reports the one picked", () => {
    const onChange = vi.fn();
    render(<MetricRangePicker value="1h" onChange={onChange} />);
    expect(screen.getAllByRole<HTMLInputElement>("radio").map((radio) => radio.labels?.[0]?.textContent)).toEqual([
        "Live",
        "1h",
        "6h",
        "24h",
        "7d",
        "30d",
    ]);
    fireEvent.click(screen.getByRole("radio", { name: "7d" }));
    expect(onChange).toHaveBeenCalledWith("7d");
});

it("shows the value now and the chart over the range", async () => {
    render(
        <MetricChartCard
            title="CPU"
            range="1h"
            now={NOW}
            points={[{ at: NOW, used: 1 }]}
            headline="12%"
            detail="0.5 of 4 cores"
            series={series}
            format={format}
        />,
    );
    expect(screen.getByText("CPU")).toBeTruthy();
    expect(screen.getByText("12%")).toBeTruthy();
    expect(screen.getByText("0.5 of 4 cores")).toBeTruthy();
    expect(await screen.findByTestId("chart")).toBeTruthy();
    expect(mocks.chart).toHaveBeenLastCalledWith(
        expect.objectContaining({ domain: [NOW - 3_600_000, NOW], stepMs: 60_000, series }),
        undefined,
    );
    // One series needs no legend: the title names it.
    expect(document.querySelector(".legend")).toBeNull();
});

it("keeps its shape while loading, says when there is nothing to draw, and lists several series", () => {
    const { container } = render(
        <MetricChartCard title="CPU" range="1h" now={NOW} points={undefined} series={series} format={format} />,
    );
    expect(container.querySelectorAll(".skel").length).toBeGreaterThan(0);
    cleanup();
    render(
        <MetricChartCard
            title="Network"
            range="1h"
            now={NOW}
            points={[]}
            series={[...series, { key: "out", label: "Out", color: "var(--chart-1)" }]}
            format={format}
            emptyText="Nothing yet."
        />,
    );
    expect(screen.getByText("Nothing yet.")).toBeTruthy();
    expect(screen.getByText("—")).toBeTruthy();
    expect([...document.querySelectorAll(".legend > span")].map((item) => item.textContent)).toEqual(["Used", "Out"]);
});

it("says there is nothing to draw, rather than an empty plot, when the range's rows hold no reading", () => {
    mocks.chart.mockClear();
    render(
        <MetricChartCard
            title="CPU"
            range="1h"
            now={NOW}
            points={[
                { at: NOW - 120_000, used: null },
                { at: NOW - 60_000, used: null },
            ]}
            series={series}
            format={format}
        />,
    );
    expect(
        screen.getByText("No data for this range yet. Charts fill in a minute after Fastploy starts recording."),
    ).toBeTruthy();
    expect(mocks.chart).not.toHaveBeenCalled();
});
