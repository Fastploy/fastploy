import { afterEach, describe, expect, it } from "vitest";
import { rememberPref } from "@/web/lib/utils/browser-prefs.utils";
import { toggleTheme } from "./theme";

const root = document.documentElement;

afterEach(() => {
    rememberPref("fp-theme", "dark");
    root.dataset.theme = "dark";
    root.classList.add("dark");
});

describe("toggleTheme", () => {
    it("switches dark to light and back, on the page and in the cookie index.html reads before the first paint", () => {
        root.dataset.theme = "dark";
        root.classList.add("dark");

        toggleTheme();
        expect(root.dataset.theme).toBe("light");
        expect(root.classList.contains("dark")).toBe(false);
        expect(document.cookie).toMatch(/(?:^|; )fp-theme=light(?:;|$)/);

        toggleTheme();
        expect(root.dataset.theme).toBe("dark");
        expect(root.classList.contains("dark")).toBe(true);
        expect(document.cookie).toMatch(/(?:^|; )fp-theme=dark(?:;|$)/);
    });

    it("switches from what the page shows, even when another tab changed the cookie", () => {
        root.dataset.theme = "dark";
        rememberPref("fp-theme", "light");

        toggleTheme();
        expect(root.dataset.theme).toBe("light");
    });
});
