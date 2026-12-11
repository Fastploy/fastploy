import { createTestApp } from "@/__tests__/app-test.utils";
import type { AppSourceInfoInputModel } from "@/shared/model/app-source-info.model";
import {
    getCredentialFieldsShown,
    getGitLookupInput,
    getNextStep,
    getStepDescription,
    getStepTitle,
    isNextDisabled,
    needsPassword,
    registryChoice,
    resetForSourceType,
    toSourceInput,
} from "./app-source-wizard.utils";
import type { StepId } from "./types";

const source = (patch: Partial<AppSourceInfoInputModel>) =>
    ({ sourceType: "GIT", buildMethod: "AUTOMATIC", ...patch }) as AppSourceInfoInputModel;

describe("source wizard steps", () => {
    it("titles and describes each step", () => {
        expect(getStepTitle("source", "GIT")).toBe("Where does this App come from?");
        expect(getStepTitle("branch", "GIT")).toBe("Choose a branch");
        expect(getStepTitle("summary", "GIT_SSH")).toBe("Review Git SSH source");
        expect(getStepTitle("summary", "CONTAINER")).toBe("Review Container image source");
        expect(getStepDescription("summary")).toBe("Save only to configure the App first, or save and deploy it now.");
        expect(getStepDescription("variables")).toBe("Set them now so the first deploy starts with them.");
        expect(getStepDescription("build")).toBe("Fastploy builds or runs the App from this source.");
    });

    it.each<[StepId, AppSourceInfoInputModel["sourceType"], boolean, StepId | undefined]>([
        ["source", "GITHUB", false, "github-repository"],
        ["source", "GIT", false, "git-url"],
        ["source", "GIT_SSH", false, "ssh-url"],
        ["source", "CONTAINER", false, "container-image"],
        ["github-repository", "GITHUB", false, "branch"],
        ["git-url", "GIT", false, "branch"],
        ["ssh-url", "GIT_SSH", false, "branch"],
        ["build", "GIT", true, "variables"],
        ["build", "GIT", false, "summary"],
        ["container-image", "CONTAINER", true, "variables"],
        ["container-image", "CONTAINER", false, "summary"],
        ["variables", "CONTAINER", true, "summary"],
        ["branch", "GIT", true, undefined],
        ["summary", "GIT", true, undefined],
    ])("continues from %s (%s, variables %s) to %s", (step, sourceType, includeVariables, expected) => {
        expect(getNextStep(step, sourceType, includeVariables)).toBe(expected);
    });

    it.each<[StepId, Partial<AppSourceInfoInputModel>, string | undefined, boolean]>([
        ["source", {}, undefined, false],
        ["github-repository", { githubAppInstallationId: "installation" }, undefined, true],
        ["github-repository", { githubAppInstallationId: "installation", githubRepositoryId: "1" }, undefined, false],
        ["git-url", { gitUrl: "  " }, undefined, true],
        ["git-url", { gitUrl: "https://git.example.com/repo.git" }, undefined, false],
        ["ssh-url", { gitUrl: "git@example.com:repo.git" }, undefined, true],
        ["ssh-url", { gitUrl: "git@example.com:repo.git" }, "ssh-ed25519 key", false],
        ["ssh-url", {}, "ssh-ed25519 key", true],
        ["branch", {}, undefined, true],
        ["branch", { gitBranch: "main" }, undefined, false],
        ["build", { buildMethod: "DOCKERFILE", dockerfilePath: " " }, undefined, true],
        ["build", { buildMethod: "DOCKERFILE", dockerfilePath: "./Dockerfile" }, undefined, false],
        ["build", { buildMethod: "AUTOMATIC" }, undefined, false],
        ["container-image", {}, undefined, true],
        ["container-image", { containerImageSource: "nginx" }, undefined, false],
    ])("disables Continue on %s with %o: %s", (step, patch, publicKey, expected) => {
        expect(isNextDisabled(step, source(patch), publicKey, [false, false])).toBe(expected);
    });

    it("asks for a password with a username on another host than the saved one", () => {
        const saved = { gitUrl: "https://git.example.com/shop.git", containerImageSource: "ghcr.io/acme/shop" };
        const git = (patch: Partial<AppSourceInfoInputModel>) =>
            needsPassword("git-url", source({ gitUrl: "https://git.example.org/shop.git", ...patch }), saved);
        expect(git({ gitUsername: "ci" })).toBe(true);
        expect(git({ gitUsername: "ci", gitToken: "typed" })).toBe(false);
        expect(git({ gitUsername: "ci", gitUrl: "https://git.example.com/blog.git" })).toBe(false);
        expect(git({ gitUsername: "" })).toBe(false);
        const image = (patch: Partial<AppSourceInfoInputModel>) =>
            needsPassword("container-image", source({ containerRegistryUsername: "ci", ...patch }), saved);
        expect(image({ containerImageSource: "quay.io/acme/shop" })).toBe(true);
        expect(image({ containerImageSource: "quay.io/acme/shop", containerRegistryPassword: "typed" })).toBe(false);
        expect(image({ containerImageSource: "ghcr.io/acme/blog" })).toBe(false);
        expect(needsPassword("summary", source({ gitUsername: "ci" }), saved)).toBe(false);
    });

    it("disables Continue while a lookup runs", () => {
        expect(isNextDisabled("source", source({}), undefined, [false, true])).toBe(true);
    });
});

describe("source wizard form data", () => {
    it("keeps the entries when the same source type is chosen again", () => {
        const current = source({ gitUrl: "https://git.example.com/repo.git" });
        expect(resetForSourceType(current, "GIT")).toBe(current);
    });

    it.each(["GIT", "GITHUB", "GIT_SSH", "CONTAINER"] as const)("starts %s empty", (sourceType) => {
        const previous = sourceType === "CONTAINER" ? "GIT" : "CONTAINER";
        const reset = resetForSourceType(
            source({ sourceType: previous, gitUrl: "x", containerImageSource: "x" }),
            sourceType,
        );
        expect(reset).toMatchObject({ sourceType, buildMethod: "AUTOMATIC", dockerfilePath: "./Dockerfile" });
        expect(Object.values(reset).filter((value) => value !== "" && value !== reset.sourceType)).toEqual([
            "AUTOMATIC",
            "./Dockerfile",
        ]);
    });

    it("reads the saved source of an App with empty strings for missing values", () => {
        expect(toSourceInput(createTestApp({ appType: "APP", sourceType: "GIT", buildMethod: null as never }))).toEqual(
            {
                sourceType: "GIT",
                buildMethod: "AUTOMATIC",
                containerImageSource: "",
                containerRegistryConnectionId: "",
                containerRegistryUsername: "",
                containerRegistryPassword: "",
                gitUrl: "",
                gitBranch: "",
                gitUsername: "",
                gitToken: "",
                gitConnectionId: "",
                githubAppInstallationId: "",
                githubRepositoryId: "",
                githubRepositoryOwner: "",
                githubRepositoryName: "",
                dockerfilePath: "./Dockerfile",
                rootDirectory: "",
            },
        );
    });

    it("reads saved values and keeps databases on container images", () => {
        const app = createTestApp({
            appType: "POSTGRES",
            sourceType: "GIT",
            buildMethod: "DOCKERFILE",
            containerImageSource: "postgres:18",
            containerRegistryConnectionId: "registry",
            containerRegistryUsername: "user",
            containerRegistryPassword: "password",
            gitUrl: "https://git.example.com/repo.git",
            gitBranch: "main",
            gitUsername: "git",
            gitToken: "token",
            gitConnectionId: "connection",
            githubAppInstallationId: "installation",
            githubRepositoryId: "1",
            githubRepositoryOwner: "team",
            githubRepositoryName: "repo",
            dockerfilePath: "./web.Dockerfile",
            rootDirectory: "apps/web",
        });
        expect(toSourceInput(app)).toMatchObject({
            sourceType: "CONTAINER",
            buildMethod: "DOCKERFILE",
            containerImageSource: "postgres:18",
            containerRegistryUsername: "user",
            gitUsername: "git",
            // Stored passwords and tokens never reach the page, even when the App object carries them.
            containerRegistryPassword: "",
            gitToken: "",
            githubRepositoryName: "repo",
            dockerfilePath: "./web.Dockerfile",
            rootDirectory: "apps/web",
        });
    });

    it("asks for credentials once there is something to use them with", () => {
        expect(getCredentialFieldsShown(source({ gitUrl: " " }))).toEqual({ git: false, registry: false });
        expect(getCredentialFieldsShown(source({ gitUrl: "https://git.example.com/repo.git" }))).toEqual({
            git: true,
            registry: false,
        });
        expect(getCredentialFieldsShown(source({ sourceType: "GIT_SSH", gitUrl: "git@example.com:repo.git" }))).toEqual(
            {
                git: false,
                registry: false,
            },
        );
        expect(getCredentialFieldsShown(source({ sourceType: "CONTAINER", containerImageSource: "nginx" }))).toEqual({
            git: false,
            registry: true,
        });
    });

    it("builds the branch lookup for each Git source", () => {
        expect(
            getGitLookupInput(
                source({ sourceType: "GITHUB", githubAppInstallationId: "i", githubRepositoryId: "1", gitUrl: "x" }),
            ),
        ).toEqual({
            sourceType: "GITHUB",
            githubAppInstallationId: "i",
            githubRepositoryId: "1",
            githubRepositoryOwner: "",
            githubRepositoryName: "",
        });
        expect(getGitLookupInput(source({ sourceType: "GITHUB" }))).toMatchObject({ githubAppInstallationId: "" });
        expect(getGitLookupInput(source({ gitUrl: "https://git.example.com/repo.git", gitToken: "t" }))).toEqual({
            sourceType: "GIT",
            gitUrl: "https://git.example.com/repo.git",
            gitUsername: undefined,
            gitToken: "t",
            gitConnectionId: undefined,
        });
        expect(getGitLookupInput(source({}))).toMatchObject({ sourceType: "GIT", gitUrl: "" });
        expect(getGitLookupInput(source({ sourceType: "GIT_SSH", gitUrl: "git@example.com:repo.git" }))).toEqual({
            sourceType: "GIT_SSH",
            gitUrl: "git@example.com:repo.git",
        });
        expect(getGitLookupInput(source({ sourceType: "GIT_SSH" }))).toEqual({ sourceType: "GIT_SSH", gitUrl: "" });
    });
});

describe("registryChoice", () => {
    it("reads a chosen connection, credentials of the App, or the best match", () => {
        expect(registryChoice({ containerRegistryConnectionId: "ghcr" })).toBe("ghcr");
        expect(registryChoice({ containerRegistryConnectionId: null })).toBe("manual");
        expect(registryChoice({ containerRegistryConnectionId: "", containerRegistryUsername: "me" })).toBe("manual");
        expect(registryChoice({ containerRegistryConnectionId: "", containerRegistryUsername: "" })).toBe("auto");
        expect(registryChoice({})).toBe("auto");
    });
});
