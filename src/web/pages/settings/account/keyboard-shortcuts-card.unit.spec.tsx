import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { letterShortcutsOn } from "@/web/lib/palette/letter-shortcuts";
import { rememberPref } from "@/web/lib/utils/browser-prefs.utils";
import KeyboardShortcutsCard from "./keyboard-shortcuts-card";

beforeEach(() => rememberPref("fp-letter-shortcuts", ""));
afterEach(cleanup);

it("has letter shortcuts on by default, and turns them off and on again for this browser", () => {
    render(<KeyboardShortcutsCard />);
    const toggle = screen.getByRole("switch", { name: /Letter shortcuts, such as G then P for Projects/ });
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(letterShortcutsOn()).toBe(true);

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(letterShortcutsOn()).toBe(false);
    expect(document.cookie).toContain("fp-letter-shortcuts=off");

    fireEvent.click(toggle);
    expect(letterShortcutsOn()).toBe(true);
});

it("shows the choice this browser remembers", () => {
    rememberPref("fp-letter-shortcuts", "off");
    render(<KeyboardShortcutsCard />);
    expect(screen.getByRole("switch").getAttribute("aria-checked")).toBe("false");
});
