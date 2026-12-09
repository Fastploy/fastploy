import { automaticBuildReason, isBuildVariable, normalizeBuildVariableNames } from "./build-variables.utils";

describe("build variables", () => {
    it("names the framework that reads a public prefix, preferring the longest prefix", () => {
        expect(automaticBuildReason("NEXT_PUBLIC_API_URL")).toBe("Next.js");
        expect(automaticBuildReason("NUXT_PUBLIC_SITE")).toBe("Nuxt");
        expect(automaticBuildReason("EXPO_PUBLIC_KEY")).toBe("Expo");
        expect(automaticBuildReason("REACT_APP_FLAG")).toBe("Create React App");
        expect(automaticBuildReason("GATSBY_TOKEN")).toBe("Gatsby");
        expect(automaticBuildReason("VITE_API")).toBe("Vite");
        expect(automaticBuildReason("PUBLIC_URL")).toBe("Astro and SvelteKit");
        expect(automaticBuildReason("RAILPACK_SPA_OUTPUT_DIR")).toBe("Automatic build setting");
    });

    it("leaves other names to the list", () => {
        expect(automaticBuildReason("DATABASE_URL")).toBeUndefined();
        expect(automaticBuildReason("PORT")).toBeUndefined();
        expect(automaticBuildReason("MY_NEXT_PUBLIC_URL")).toBeUndefined();
    });

    it("reads a variable at build when it is marked or automatic", () => {
        expect(isBuildVariable("SENTRY_AUTH_TOKEN", ["SENTRY_AUTH_TOKEN"])).toBe(true);
        expect(isBuildVariable("VITE_API", [])).toBe(true);
        expect(isBuildVariable("DATABASE_URL", ["SENTRY_AUTH_TOKEN"])).toBe(false);
    });

    it("stores each marked name once, sorted, without automatic ones", () => {
        expect(normalizeBuildVariableNames(["B", "A", "B", "NEXT_PUBLIC_X"])).toEqual(["A", "B"]);
    });
});
