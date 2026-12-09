import { createTestApp } from "@/__tests__/app-test.utils";
import type { AppExecutionModel } from "@/shared/model/app-extended.model";
import { appBuildConfigFingerprint } from "./app-build-config.utils";

const staging = createTestApp({
    id: "app-staging",
    name: "web",
    environmentId: "env-staging",
    sourceType: "GITHUB",
    githubRepositoryId: "42",
    gitUrl: "https://github.com/acme/web.git",
    buildMethod: "DOCKERFILE",
    buildVariableNames: ["SENTRY_AUTH_TOKEN"],
});
const variables = { NEXT_PUBLIC_API_URL: "https://api", SENTRY_AUTH_TOKEN: "secret" };
const fingerprint = (app: AppExecutionModel, buildVariables = variables) =>
    appBuildConfigFingerprint(app, buildVariables);

describe("appBuildConfigFingerprint", () => {
    it("names no App, so another App building the same inputs gets the same fingerprint", () => {
        const production = createTestApp({
            ...staging,
            id: "app-production",
            name: "frontend",
            environmentId: "env-production",
            projectId: "other-project",
        });

        expect(fingerprint(production)).toBe(fingerprint(staging));
    });

    it("reveals no variable value", () => {
        expect(fingerprint(staging)).toMatch(/^[0-9a-f]{64}$/);
        expect(fingerprint(staging)).not.toContain("secret");
    });

    it.each<[string, Partial<AppExecutionModel>]>([
        ["another GitHub repository", { githubRepositoryId: "43" }],
        ["another build method", { buildMethod: "RAILPACK" }],
        ["another Dockerfile", { dockerfilePath: "./web.Dockerfile" }],
        ["another build context", { dockerBuildContext: "./web" }],
        ["another build target", { dockerBuildTarget: "production" }],
        ["other build arguments", { dockerBuildArgs: "MODE=prod" }],
        ["another root directory", { rootDirectory: "apps/web" }],
        ["other names marked Used at build", { buildVariableNames: [] }],
    ])("changes with %s", (_change, settings) => {
        expect(fingerprint(createTestApp({ ...staging, ...settings }))).not.toBe(fingerprint(staging));
    });

    it("changes with a build variable's value, and keeps the order of variables out of it", () => {
        expect(fingerprint(staging, { ...variables, NEXT_PUBLIC_API_URL: "https://b" })).not.toBe(fingerprint(staging));
        expect(fingerprint(staging, { SENTRY_AUTH_TOKEN: "secret", NEXT_PUBLIC_API_URL: "https://api" })).toBe(
            fingerprint(staging),
        );
    });

    it("keys a Git repository by its URL, whatever scheme, user or suffix names it", () => {
        const git = (gitUrl: string) => fingerprint(createTestApp({ ...staging, sourceType: "GIT", gitUrl }));

        expect(git("git@github.com:Acme/web.git")).toBe(git("https://github.com/acme/web"));
        expect(git("https://token@github.com/acme/web/")).toBe(git("ssh://git@github.com/acme/web.git"));
        expect(git("https://github.com/acme/api")).not.toBe(git("https://github.com/acme/web"));
        // A GitHub App's ID wins over its URL; a Git App's leftover ID does not.
        expect(git("https://github.com/acme/web")).not.toBe(fingerprint(staging));
        expect(git("not a url")).toBe(git("not a url"));
    });
});
