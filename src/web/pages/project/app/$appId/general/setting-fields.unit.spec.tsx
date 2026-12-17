import { cleanup, render, screen } from "@testing-library/react";
import { Subsection } from "./setting-fields";

afterEach(cleanup);

it("marks a subsection that holds one card named like it, so the card's own title gives way to its heading", () => {
    render(
        <Subsection title="Traffic rules" mergeHeading>
            <p>Rules</p>
        </Subsection>,
    );
    const heading = screen.getByRole("heading", { name: "Traffic rules" });
    expect(heading.hasAttribute("data-settings-heading")).toBe(true);
    expect(heading.parentElement?.hasAttribute("data-merge-heading")).toBe(true);
});

it("leaves a subsection of several fields with its heading and nothing to merge", () => {
    render(
        <Subsection title="Public networking">
            <p>Domains</p>
        </Subsection>,
    );
    const heading = screen.getByRole("heading", { name: "Public networking" });
    expect(heading.hasAttribute("data-settings-heading")).toBe(false);
    expect(heading.parentElement?.hasAttribute("data-merge-heading")).toBe(false);
});
