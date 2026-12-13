import { buildVariableNameProblem, changedBuildVariableNames } from "./build-variables.utils";

describe("buildVariableNameProblem", () => {
    it("accepts a new variable name", () => {
        expect(buildVariableNameProblem("SENTRY_AUTH_TOKEN", ["NPM_TOKEN"])).toBeUndefined();
    });

    it("refuses invalid, automatic and already marked names", () => {
        expect(buildVariableNameProblem("1BAD", [])).toBe("Use letters, digits and underscores.");
        expect(buildVariableNameProblem("", [])).toBe("Use letters, digits and underscores.");
        expect(buildVariableNameProblem("VITE_API", [])).toBe("Builds read VITE_API automatically (Vite).");
        expect(buildVariableNameProblem("NPM_TOKEN", ["NPM_TOKEN"])).toBe("NPM_TOKEN is already used at build.");
    });
});

describe("changedBuildVariableNames", () => {
    it("counts each name marked or unmarked since the saved list, in any order", () => {
        expect(changedBuildVariableNames(["NPM_TOKEN", "SENTRY_AUTH_TOKEN"], ["SENTRY_AUTH_TOKEN", "NPM_TOKEN"])).toBe(
            0,
        );
        expect(changedBuildVariableNames(["NPM_TOKEN"], ["NPM_TOKEN", "API_KEY"])).toBe(1);
        expect(changedBuildVariableNames(["NPM_TOKEN", "OLD"], ["API_KEY", "OTHER"])).toBe(4);
    });
});
