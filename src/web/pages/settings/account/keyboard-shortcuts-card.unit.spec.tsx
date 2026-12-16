const toast = vi.hoisted(() => ({ success: vi.fn() }));
vi.mock("sonner", () => ({ toast }));

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { TooltipProvider } from "@/web/components/ui/tooltip";
import { letterShortcutsOn } from "@/web/lib/palette/letter-shortcuts";
import { rememberPref } from "@/web/lib/utils/browser-prefs.utils";
import KeyboardShortcutsRow from "./keyboard-shortcuts-card";

const renderRow = () =>
    render(
        <TooltipProvider>
            <KeyboardShortcutsRow />
        </TooltipProvider>,
    );

beforeEach(() => rememberPref("fp-letter-shortcuts", ""));
afterEach(cleanup);

it("has letter shortcuts on by default, and turns them off and on again for this browser", () => {
    renderRow();
    const toggle = screen.getByRole("switch", { name: "Keyboard shortcuts" });
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(letterShortcutsOn()).toBe(true);

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(letterShortcutsOn()).toBe(false);
    expect(document.cookie).toContain("fp-letter-shortcuts=off");
    expect(toast.success).toHaveBeenLastCalledWith("Keyboard shortcuts off");

    fireEvent.click(toggle);
    expect(letterShortcutsOn()).toBe(true);
    expect(toast.success).toHaveBeenLastCalledWith("Keyboard shortcuts on");
});

it("shows the choice this browser remembers", () => {
    rememberPref("fp-letter-shortcuts", "off");
    renderRow();
    expect(screen.getByRole("switch").getAttribute("aria-checked")).toBe("false");
});
