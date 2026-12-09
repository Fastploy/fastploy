import { cleanup, fireEvent, render, screen } from "@testing-library/react";

vi.mock("@/web/components/custom/choice-select", () => ({
    ChoiceSelect: ({
        value,
        options,
        onValueChange,
        triggerProps,
    }: {
        value: string;
        options: { value: string }[];
        onValueChange: (value: string) => void;
        triggerProps: { "aria-label": string };
    }) => (
        <select aria-label={triggerProps["aria-label"]} value={value} onChange={(e) => onValueChange(e.target.value)}>
            {options.map((option) => (
                <option key={option.value}>{option.value}</option>
            ))}
            <option>TB</option>
        </select>
    ),
}));

import { CoresInput, MegabytesInput } from "./resource-inputs";
import { formatCores, formatMegabytes } from "./resource-inputs.utils";

afterEach(cleanup);

describe("MegabytesInput", () => {
    it("shows a whole number of GB in GB, stores what is typed in MB, and keeps the size across units", () => {
        const onChange = vi.fn();
        const { rerender } = render(<MegabytesInput id="memory" value={6144} onChange={onChange} />);
        const size = screen.getByRole("spinbutton") as HTMLInputElement;
        const unit = screen.getByLabelText("Unit") as HTMLSelectElement;
        expect([size.value, unit.value, size.id]).toEqual(["6", "GB", "memory"]);

        fireEvent.change(size, { target: { value: "1.5" } });
        expect(onChange).toHaveBeenLastCalledWith(1536);
        rerender(<MegabytesInput id="memory" value={1536} onChange={onChange} />);

        fireEvent.change(unit, { target: { value: "MB" } });
        expect((screen.getByRole("spinbutton") as HTMLInputElement).value).toBe("1536");
        fireEvent.change(unit, { target: { value: "TB" } });
        expect(unit.value).toBe("MB");

        fireEvent.change(screen.getByRole("spinbutton"), { target: { value: "" } });
        expect(onChange).toHaveBeenLastCalledWith(null);
    });

    it("starts in MB for a size that is not a whole number of GB, and in the default unit when empty", () => {
        render(<MegabytesInput value={1536} onChange={vi.fn()} />);
        expect((screen.getByLabelText("Unit") as HTMLSelectElement).value).toBe("MB");
        cleanup();
        render(<MegabytesInput value={null} onChange={vi.fn()} defaultUnit="GB" placeholder="ex. 30" />);
        expect((screen.getByLabelText("Unit") as HTMLSelectElement).value).toBe("GB");
        expect(screen.getByPlaceholderText("ex. 30")).toBeTruthy();
    });
});

describe("CoresInput", () => {
    it("shows millicores as cores, keeps the typed text while focused, and stores millicores", () => {
        const onChange = vi.fn();
        render(<CoresInput value={1500} onChange={onChange} />);
        const cores = screen.getByRole("spinbutton") as HTMLInputElement;
        expect([cores.value, cores.placeholder]).toEqual(["1.5", "No limit"]);
        fireEvent.focus(cores);
        fireEvent.change(cores, { target: { value: "0.25" } });
        expect(onChange).toHaveBeenLastCalledWith(250);
        // The parent has not passed 250 back yet; the field still shows what was typed.
        expect(cores.value).toBe("0.25");
        fireEvent.change(cores, { target: { value: "abc" } });
        expect(onChange).toHaveBeenLastCalledWith(null);
        fireEvent.blur(cores);
        expect(cores.value).toBe("1.5");
    });
});

it("formats sizes in MB and GB, and millicores as cores", () => {
    expect([formatMegabytes(512), formatMegabytes(1536), formatMegabytes(6144)]).toEqual(["512 MB", "1.5 GB", "6 GB"]);
    expect([formatCores(250), formatCores(4000)]).toEqual(["0.25", "4"]);
});
