import { cleanup, render } from "@testing-library/react";
import { initialsOf } from "@/shared/format/initials";
import { Avatar } from "./avatar";

afterEach(cleanup);

it("takes up to two initials from a name, or from an email's name part", () => {
    expect(initialsOf("Ada Lovelace")).toBe("AL");
    expect(initialsOf("ada king lovelace")).toBe("AK");
    expect(initialsOf("ada.lovelace@example.com")).toBe("AL");
    expect(initialsOf("grace-hopper")).toBe("GH");
    expect(initialsOf("  ")).toBe("?");
});

it("draws the same picture for the same name, hidden from screen readers", () => {
    const palette = (name: string) => {
        const { container } = render(<Avatar name={name} />);
        const avatar = container.querySelector(".avatar") as HTMLElement;
        expect(avatar.getAttribute("aria-hidden")).toBe("true");
        return avatar.getAttribute("data-palette");
    };
    const first = palette("Ada Lovelace");
    expect(Number(first)).toBeGreaterThanOrEqual(0);
    expect(Number(first)).toBeLessThan(10);
    expect(palette("Ada Lovelace")).toBe(first);
    // Across a few names the palettes differ, so people tell each other apart.
    expect(new Set(["Ada", "Grace", "Alan", "Edsger", "Barbara"].map(palette)).size).toBeGreaterThan(1);
});

it("keeps each picture's gradients its own, so two avatars on a page never share an id", () => {
    const { container } = render(
        <>
            <Avatar name="Ada" />
            <Avatar name="Ada" />
        </>,
    );
    const ids = [...container.querySelectorAll("radialGradient")].map((gradient) => gradient.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(container.querySelectorAll(".av-ini")[0].textContent).toBe("A");
});
