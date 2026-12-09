// @vitest-environment jsdom

import { render } from "@testing-library/react";
import { createElement } from "react";
import { CardDescription, CardHeader } from "./card";

describe("CardDescription", () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it("renders structured descriptions without invalid paragraph nesting", () => {
        const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
        const view = render(
            createElement(CardDescription, null, "Details", createElement("div", null, "Nested content")),
        );
        const messages = consoleError.mock.calls.flat().map(String).join("\n");

        expect(view.container.firstElementChild?.tagName).toBe("DIV");
        expect(messages).not.toMatch(/cannot be a descendant|cannot contain/i);
    });
});

describe("CardHeader", () => {
    it("stacks a plain header, and lays out leading and action slots in a row", () => {
        const plain = render(createElement(CardHeader, null, "Title"));
        expect(plain.container.firstElementChild?.className).toContain("flex-col");
        plain.unmount();

        const slotted = render(
            createElement(CardHeader, { leading: "Icon", actions: "Edit", className: "custom" }, "Title"),
        );
        const header = slotted.container.firstElementChild;
        expect(header?.className).toContain("flex-row");
        expect(header?.className).toContain("custom");
        expect([...(header?.children ?? [])].map((slot) => slot.textContent)).toEqual(["Icon", "Title", "Edit"]);
        slotted.unmount();

        const actionsOnly = render(createElement(CardHeader, { actions: "Edit" }, "Title"));
        expect([...(actionsOnly.container.firstElementChild?.children ?? [])].map((slot) => slot.textContent)).toEqual([
            "Title",
            "Edit",
        ]);
    });
});
