import { cleanup, fireEvent, renderHook } from "@testing-library/react";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { LETTER_SHORTCUTS_COOKIE, rememberPref } from "@/web/lib/utils/browser-prefs.utils";
import { foldsSidebar, togglesSidebar, usePaletteShortcuts } from "./use-palette-shortcuts";

vi.mock("@/web/lib/permissions/use-permissions", () => ({
    usePermissions: () => ({ me: undefined }),
    permissionsOf: () => ({}),
}));

const key = (init: KeyboardEventInit, target: EventTarget = document.body) => {
    const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
    Object.defineProperty(event, "target", { value: target });
    return event;
};

/** A Radix menu as it stands open, or fading out once closed. */
function menu(state: "open" | "closed") {
    const element = document.createElement("div");
    element.setAttribute("role", "menu");
    element.setAttribute("data-state", state);
    document.body.append(element);
    return element;
}

beforeEach(() => {
    document.body.innerHTML = "";
    rememberPref(LETTER_SHORTCUTS_COOKIE, "on");
});
afterEach(cleanup);

describe("togglesSidebar", () => {
    it("takes ⌘B and Ctrl+B outside a field and any open overlay", () => {
        expect(togglesSidebar(key({ key: "b", metaKey: true }))).toBe(true);
        expect(togglesSidebar(key({ key: "b", ctrlKey: true }))).toBe(true);
        expect(togglesSidebar(key({ key: "b" }))).toBe(false);
        expect(togglesSidebar(key({ key: "b", metaKey: true, shiftKey: true }))).toBe(false);
        expect(togglesSidebar(key({ key: "b", metaKey: true }, document.createElement("textarea")))).toBe(false);
        menu("open");
        expect(togglesSidebar(key({ key: "b", metaKey: true }))).toBe(false);
    });
});

describe("foldsSidebar", () => {
    it("takes a plain [ outside a field, once per press", () => {
        expect(foldsSidebar(key({ key: "[" }))).toBe(true);
        expect(foldsSidebar(key({ key: "[", repeat: true }))).toBe(false);
        expect(foldsSidebar(key({ key: "[", metaKey: true }))).toBe(false);
        expect(foldsSidebar(key({ key: "]" }))).toBe(false);
        expect(foldsSidebar(key({ key: "[" }, document.createElement("input")))).toBe(false);
        // Layouts that type [ with Option or AltGr.
        expect(foldsSidebar(key({ key: "[", altKey: true }))).toBe(true);
    });

    it("leaves [ to an open menu, but not to one fading out after it closed", () => {
        const open = menu("open");
        expect(foldsSidebar(key({ key: "[" }))).toBe(false);
        open.setAttribute("data-state", "closed");
        expect(foldsSidebar(key({ key: "[" }))).toBe(true);
    });

    it("obeys the person's choice to turn letter shortcuts off", () => {
        rememberPref(LETTER_SHORTCUTS_COOKIE, "off");
        expect(foldsSidebar(key({ key: "[" }))).toBe(false);
    });
});

describe("usePaletteShortcuts", () => {
    it("opens the palette with ⌘K and with ?, but not with ? typed into a field or under an open menu", () => {
        const togglePalette = vi.fn();
        renderHook(() => usePaletteShortcuts(togglePalette), { wrapper: createTestRouter().wrapper });
        fireEvent.keyDown(document, { key: "k", metaKey: true });
        expect(togglePalette).toHaveBeenCalledTimes(1);
        fireEvent.keyDown(document, { key: "?", shiftKey: true });
        expect(togglePalette).toHaveBeenCalledTimes(2);

        const field = document.createElement("input");
        document.body.append(field);
        fireEvent.keyDown(field, { key: "?", shiftKey: true });
        const open = menu("open");
        fireEvent.keyDown(document, { key: "?", shiftKey: true });
        expect(togglePalette).toHaveBeenCalledTimes(2);
        open.setAttribute("data-state", "closed");
        fireEvent.keyDown(document, { key: "?", shiftKey: true });
        expect(togglePalette).toHaveBeenCalledTimes(3);
    });
});
