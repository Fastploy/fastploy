import { matchesWatchPaths } from "./watch-paths.utils";

describe("matchesWatchPaths", () => {
    it("deploys when nothing is watched or the push has no file list", () => {
        expect(matchesWatchPaths([], ["README.md"])).toBe(true);
        expect(matchesWatchPaths(["apps/web/**"], [])).toBe(true);
    });

    it("matches globs and plain folders", () => {
        expect(matchesWatchPaths(["apps/web/**"], ["apps/web/src/index.ts"])).toBe(true);
        expect(matchesWatchPaths(["apps/web"], ["apps/web/package.json"])).toBe(true);
        expect(matchesWatchPaths(["./apps/web/"], ["apps/web/package.json"])).toBe(true);
        expect(matchesWatchPaths(["*.md"], ["README.md"])).toBe(true);
    });

    it("skips pushes that only touch other paths", () => {
        expect(matchesWatchPaths(["apps/web/**", "packages/ui"], ["apps/api/src/index.ts", "docs/a.md"])).toBe(false);
        expect(matchesWatchPaths(["apps/web"], ["apps/website/index.ts"])).toBe(false);
    });
});
