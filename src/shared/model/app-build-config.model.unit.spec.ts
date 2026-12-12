import { describe, expect, it } from "vitest";
import { normalizeRootDirectory } from "./app-build-config.model";

describe("normalizeRootDirectory", () => {
    it.each([
        ["apps/web", "apps/web"],
        ["./apps//web/", "apps/web"],
        ["apps/./web", "apps/web"],
        ["", null],
        [".", null],
        ["./", null],
    ])("reads %j as %j", (path, folder) => {
        expect(normalizeRootDirectory(path)).toBe(folder);
    });
});
