import { cleanup, render, screen } from "@testing-library/react";
import { ChoiceSelect } from "./choice-select";

afterEach(cleanup);

const options = [
    { value: "a", label: "Hostinger" },
    { value: "none", label: "No Compute" },
];

it("names the chosen option in the trigger before the list has ever opened", () => {
    render(<ChoiceSelect value="none" options={options} triggerProps={{ "aria-label": "Compute" }} />);
    expect(screen.getByRole("combobox", { name: "Compute" }).textContent).toBe("No Compute");
});

it("falls back to the placeholder when nothing is chosen", () => {
    render(<ChoiceSelect options={options} placeholder="Pick one" triggerProps={{ "aria-label": "Compute" }} />);
    expect(screen.getByRole("combobox", { name: "Compute" }).textContent).toBe("Pick one");
});
