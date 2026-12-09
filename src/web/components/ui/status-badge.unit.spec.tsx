import { render, screen } from "@testing-library/react";
import { StatusBadge } from "./status-badge";

describe("StatusBadge with an object and a status", () => {
    it("shows the registry's word with an icon and says what it means", () => {
        render(<StatusBadge object="deployment" status="ERROR" />);
        const badge = screen.getByText("Failed");
        expect(badge.className).toContain("text-danger");
        expect(badge.querySelector("svg")).not.toBeNull();
        expect(badge.getAttribute("title")).toBe("It stopped with an error; the previous version kept running.");
    });

    it("shows a spinner instead of the icon while work is in flight", () => {
        render(<StatusBadge object="deployment" status="BUILDING" />);
        const badge = screen.getByText("Building");
        expect(badge.querySelectorAll("svg")).toHaveLength(1);
        expect(badge.querySelector("svg")?.getAttribute("class")).toContain("animate-spin");
    });

    it("reads a status the object doesn't list as its own word", () => {
        render(<StatusBadge object="operator" status="ROLLED_BACK" />);
        const badge = screen.getByText("Rolled back");
        expect(badge.querySelector("svg")).not.toBeNull();
        expect(badge.hasAttribute("title")).toBe(false);
    });
});

describe("StatusBadge with a tone", () => {
    it("is a plain labelled chip", () => {
        render(<StatusBadge tone="neutral">Built in</StatusBadge>);
        const badge = screen.getByText("Built in");
        expect(badge.querySelector("svg")).toBeNull();
        expect(badge.className).toContain("text-muted-foreground");
    });
});
