import { buildVariableNameProblem } from "./build-variables.utils";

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
