import { describe, expect, it } from "vitest";
import { resolveAppIconSource, resolveTemplateIconSource } from "./app-icon.utils";

describe("app icon utilities", () => {
    it("uses the canonical database logo for database apps", () => {
        expect(resolveAppIconSource({ appType: "POSTGRES", iconSource: "wrong.svg" })).toBe(
            "/template-icons/postgres.svg",
        );
    });

    it("resolves local template filenames", () => {
        expect(resolveTemplateIconSource("mysql.svg")).toBe("/template-icons/mysql.svg");
    });

    it("preserves absolute and remote icon sources", () => {
        expect(resolveTemplateIconSource("/custom/app.svg")).toBe("/custom/app.svg");
        expect(resolveTemplateIconSource("https://cdn.example.com/app.svg")).toBe("https://cdn.example.com/app.svg");
    });

    it("returns no icon for a custom app without icon metadata", () => {
        expect(resolveAppIconSource({ appType: "APP" })).toBeUndefined();
    });
});
