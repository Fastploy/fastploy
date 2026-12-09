import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { SegmentedControl, SegmentedControlItem } from "./segmented-control";

afterEach(cleanup);

function renderZones(onValueChange = vi.fn()) {
    render(
        <SegmentedControl aria-label="Time zone" value="local" onValueChange={onValueChange}>
            <SegmentedControlItem value="local">Your time zone</SegmentedControlItem>
            <SegmentedControlItem value="utc">UTC</SegmentedControlItem>
            <SegmentedControlItem value="other" disabled>
                Other
            </SegmentedControlItem>
            <SegmentedControlItem value="icon" aria-label="Canvas">
                <svg aria-hidden="true" />
            </SegmentedControlItem>
        </SegmentedControl>,
    );
    return onValueChange;
}

describe("SegmentedControl", () => {
    it("is a radio group of one name, whose chosen option is checked", () => {
        renderZones();
        const radios = screen.getAllByRole<HTMLInputElement>("radio");

        expect(screen.getByRole("radiogroup", { name: "Time zone" })).toBeTruthy();
        expect(new Set(radios.map(({ name }) => name)).size).toBe(1);
        expect(screen.getByRole<HTMLInputElement>("radio", { name: "Your time zone" }).checked).toBe(true);
        expect(screen.getByRole<HTMLInputElement>("radio", { name: "UTC" }).checked).toBe(false);
        expect(screen.getByRole("radio", { name: "Canvas" })).toBeTruthy();
        expect(radios.some((radio) => radio.hasAttribute("aria-controls"))).toBe(false);
    });

    it("chooses an option, and keeps a disabled one out of reach", () => {
        const onValueChange = renderZones();

        fireEvent.click(screen.getByRole("radio", { name: "UTC" }));

        expect(onValueChange).toHaveBeenCalledExactlyOnceWith("utc");
        expect(screen.getByRole<HTMLInputElement>("radio", { name: "Other" }).disabled).toBe(true);
    });

    it("refuses an option outside a SegmentedControl", () => {
        vi.spyOn(console, "error").mockImplementation(() => undefined);

        expect(() => render(<SegmentedControlItem value="utc">UTC</SegmentedControlItem>)).toThrow(
            "SegmentedControlItem must be inside a SegmentedControl.",
        );
    });
});
