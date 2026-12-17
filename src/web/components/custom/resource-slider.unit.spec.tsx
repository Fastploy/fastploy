import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { ResourceSlider } from "./resource-slider";

afterEach(cleanup);

const marks = [null, 250, 500, 1_000, 2_000];
const format = (value: number | null) => (value === null ? "None" : `${value / 1_000} CPU`);
const tick = (value: number) => String(value / 1_000);

const renderSlider = (value: unknown, { onChange = vi.fn(), disabled = false } = {}) =>
    render(
        <ResourceSlider
            aria-label="CPU"
            marks={marks}
            value={value}
            onChange={onChange}
            format={format}
            tick={tick}
            disabled={disabled}
        />,
    );

const stops = () => [...document.querySelectorAll<HTMLElement>(".range-stop")];
const range = () => document.querySelector<HTMLElement>(".range");

it("snaps between the stops and hands back the stop's own value", () => {
    const onChange = vi.fn();
    renderSlider(500, { onChange });
    const slider = screen.getByRole("slider", { name: "CPU" });
    expect(slider.getAttribute("max")).toBe("4");
    expect((slider as HTMLInputElement).value).toBe("2");
    expect(slider.getAttribute("aria-valuetext")).toBe("0.5 CPU");

    fireEvent.change(slider, { target: { value: "4" } });
    expect(onChange).toHaveBeenLastCalledWith(2_000);
    fireEvent.change(slider, { target: { value: "0" } });
    expect(onChange).toHaveBeenLastCalledWith(null);
});

it("fills the track up to the current stop and marks the stops it passed", () => {
    renderSlider(1_000);
    expect(range()?.style.getPropertyValue("--range-fill")).toBe("0.75");
    expect(range()?.hasAttribute("data-empty")).toBe(false);
    expect(stops().map((stop) => stop.textContent)).toEqual(["None", "0.25", "0.5", "1", "2"]);
    expect(stops().map((stop) => stop.style.getPropertyValue("--at"))).toEqual(["0", "0.25", "0.5", "0.75", "1"]);
    expect(stops().map((stop) => stop.hasAttribute("data-reached"))).toEqual([true, true, true, true, false]);
    expect(stops().filter((stop) => stop.hasAttribute("data-current"))).toHaveLength(1);
    expect(stops()[3].hasAttribute("data-current")).toBe(true);
});

it("rests on None with an empty track when nothing is reserved", () => {
    renderSlider(undefined);
    const slider = screen.getByRole("slider", { name: "CPU" }) as HTMLInputElement;
    expect(slider.value).toBe("0");
    expect(slider.getAttribute("aria-valuetext")).toBe("None");
    expect(range()?.hasAttribute("data-empty")).toBe(true);
    expect(range()?.style.getPropertyValue("--range-fill")).toBe("0");
    expect(stops()[0].hasAttribute("data-current")).toBe(true);
});

it("keeps its stops out of the accessibility tree and greys out when it cannot change", () => {
    renderSlider(250, { disabled: true });
    expect(screen.getByRole("slider", { name: "CPU" }).hasAttribute("disabled")).toBe(true);
    expect(range()?.hasAttribute("data-disabled")).toBe(true);
    expect(document.querySelector(".range-stops")?.getAttribute("aria-hidden")).toBe("true");
    expect(document.querySelector(".range-track")?.getAttribute("aria-hidden")).toBe("true");
});
