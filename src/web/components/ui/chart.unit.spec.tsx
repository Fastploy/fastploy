import { cleanup, render, screen } from "@testing-library/react";
import type { ComponentProps } from "react";
import { type ChartConfig, ChartContainer, ChartTooltipContent } from "./chart";

vi.mock("recharts", async (importOriginal) => ({
    ...(await importOriginal<typeof import("recharts")>()),
    ResponsiveContainer: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

afterEach(cleanup);

function Icon() {
    return <svg aria-label="Failed icon" />;
}

const config = {
    succeeded: { label: "Succeeded", color: "green" },
    failed: { label: "Failed", icon: Icon, theme: { light: "red", dark: "maroon" } },
    monday: { label: "Monday" },
} satisfies ChartConfig;

type Payload = NonNullable<ComponentProps<typeof ChartTooltipContent>["payload"]>;

function renderTooltip(props: ComponentProps<typeof ChartTooltipContent>) {
    return render(
        <ChartContainer id="deploys" config={config}>
            <ChartTooltipContent {...props} />
        </ChartContainer>,
    );
}

const payload = [
    { name: "succeeded", dataKey: "succeeded", value: 1200, color: "green", payload: { day: "monday" } },
    { name: "failed", dataKey: "failed", value: 7, payload: { fill: "red", day: "monday" } },
] as unknown as Payload;

it("renders nothing while inactive or without payload", () => {
    const { container } = renderTooltip({ active: false, payload });
    expect(container.querySelector(".grid")).toBeNull();
    cleanup();
    const empty = renderTooltip({ active: true, payload: [] });
    expect(empty.container.querySelector(".grid")).toBeNull();
});

it("writes per-theme color variables for configured series only", () => {
    const { container } = renderTooltip({ active: false, payload });
    const css = container.querySelector("style")?.textContent ?? "";
    expect(css).toContain("[data-chart=chart-deploys]");
    expect(css).toContain("--color-succeeded: green;");
    expect(css).toContain("--color-failed: red;");
    expect(css).toContain(".dark [data-chart=chart-deploys]");
    expect(css).toContain("--color-failed: maroon;");
    expect(css).not.toContain("--color-monday");
});

it("labels a tooltip from the category axis label and lists each series with its value", () => {
    renderTooltip({ active: true, payload, label: "monday" });
    expect(screen.getByText("Monday")).toBeTruthy();
    expect(screen.getByText("Succeeded")).toBeTruthy();
    expect(screen.getByText("1,200")).toBeTruthy();
    expect(screen.getByText("Failed")).toBeTruthy();
    expect(screen.getByLabelText("Failed icon")).toBeTruthy();
    expect(screen.getByText("7")).toBeTruthy();
    // Only the series without an icon gets a colored indicator.
    expect(document.querySelectorAll(".bg-\\(--color-bg\\)")).toHaveLength(1);
    const indicator = document.querySelector<HTMLElement>(".bg-\\(--color-bg\\)");
    expect(indicator?.style.getPropertyValue("--color-bg")).toBe("green");
});

it("falls back to an unconfigured label as given, and hides the label when asked", () => {
    const { rerender } = renderTooltip({ active: true, payload, label: "Tuesday" });
    expect(screen.getByText("Tuesday")).toBeTruthy();
    rerender(
        <ChartContainer id="deploys" config={config}>
            <ChartTooltipContent active payload={payload} label="Tuesday" hideLabel />
        </ChartContainer>,
    );
    expect(screen.queryByText("Tuesday")).toBeNull();
});

it("labels a tooltip from the first item's config when the label is not text", () => {
    const named = [
        { name: "Series", dataKey: "series", value: 3, series: "succeeded", payload: {} },
    ] as unknown as Payload;
    renderTooltip({ active: true, payload: named, label: 5 });
    expect(screen.getByText("Succeeded").className).toBe("font-medium");
    expect(screen.getByText("Series")).toBeTruthy();
});

it("resolves an item's config key from its data row and renders nothing without a match", () => {
    const fromRow = [{ dataKey: "kind", value: 2, payload: { kind: "failed" } }] as unknown as Payload;
    renderTooltip({ active: true, payload: fromRow });
    expect(screen.getAllByText("Failed")).toHaveLength(2);
    cleanup();
    const unknown = [{ name: "other", value: 4, payload: {} }] as unknown as Payload;
    const { container } = renderTooltip({ active: true, payload: unknown });
    expect(container.querySelector("div.font-medium")).toBeNull();
    expect(screen.getByText("other")).toBeTruthy();
});

it("hands complete items to a custom formatter", () => {
    const formatter = vi.fn((value: unknown, name: unknown) => <span>{`${String(name)}=${String(value)}`}</span>);
    renderTooltip({ active: true, payload, hideLabel: true, formatter });
    expect(screen.getByText("succeeded=1200")).toBeTruthy();
    expect(screen.getByText("failed=7")).toBeTruthy();
    expect(formatter).toHaveBeenCalledWith(1200, "succeeded", payload[0], 0, payload[0].payload);
});
