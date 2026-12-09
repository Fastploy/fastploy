import {
    appDockerfileDetectionZodModel,
    appSourceInfoGitHubZodModel,
    appSourceInfoGitSshZodModel,
    appSourceInfoGitZodModel,
    appSourceInfoInputZodModel,
} from "./app-source-info.model";

describe("appSourceInfoGitZodModel", () => {
    const baseInput = {
        gitUrl: "https://github.com/example/repo.git",
        gitBranch: "main",
        gitUsername: undefined,
        gitToken: undefined,
    };

    it("allows Railpack builds without a dockerfile path", () => {
        const result = appSourceInfoGitZodModel.safeParse({
            ...baseInput,
            buildMethod: "AUTOMATIC",
        });

        expect(result.success).toBe(true);
    });

    it("requires a dockerfile path for Dockerfile builds", () => {
        const result = appSourceInfoInputZodModel.safeParse({
            ...baseInput,
            sourceType: "GIT",
            buildMethod: "DOCKERFILE",
            dockerfilePath: "",
        });

        expect(result.success).toBe(false);
    });

    it("accepts a dockerfile path for Dockerfile builds", () => {
        const result = appSourceInfoGitZodModel.safeParse({
            ...baseInput,
            buildMethod: "DOCKERFILE",
            dockerfilePath: "./Dockerfile",
        });

        expect(result.success).toBe(true);
    });
});

describe("appSourceInfoGitHubZodModel", () => {
    it("accepts a repository selected through a GitHub App installation", () => {
        const result = appSourceInfoGitHubZodModel.safeParse({
            githubAppInstallationId: "0f4e97c0-58a0-4aa4-935e-7bbcf5c61b03",
            githubRepositoryId: "123456789",
            githubRepositoryOwner: "Fastploy",
            githubRepositoryName: "deployment-fixture",
            gitBranch: "main",
            buildMethod: "AUTOMATIC",
        });

        expect(result.success).toBe(true);
    });

    it("rejects non-numeric repository IDs", () => {
        const result = appSourceInfoGitHubZodModel.safeParse({
            githubAppInstallationId: "0f4e97c0-58a0-4aa4-935e-7bbcf5c61b03",
            githubRepositoryId: "repo-id",
            githubRepositoryOwner: "Fastploy",
            githubRepositoryName: "deployment-fixture",
            gitBranch: "main",
            buildMethod: "AUTOMATIC",
        });

        expect(result.success).toBe(false);
    });
});

describe("appSourceInfoGitSshZodModel", () => {
    it("accepts SCP-style SSH URLs", () => {
        const result = appSourceInfoGitSshZodModel.safeParse({
            gitUrl: "git@github.com:example/repo.git",
            gitBranch: "main",
            buildMethod: "AUTOMATIC",
        });

        expect(result.success).toBe(true);
    });

    it("accepts ssh:// URLs", () => {
        const result = appSourceInfoGitSshZodModel.safeParse({
            gitUrl: "ssh://git@gitlab.com/example/repo.git",
            gitBranch: "main",
            buildMethod: "AUTOMATIC",
        });

        expect(result.success).toBe(true);
    });

    it("rejects HTTPS URLs for SSH source type", () => {
        const result = appSourceInfoGitSshZodModel.safeParse({
            gitUrl: "https://github.com/example/repo.git",
            gitBranch: "main",
            buildMethod: "AUTOMATIC",
        });

        expect(result.success).toBe(false);
    });

    it("requires a branch", () => {
        const result = appSourceInfoGitSshZodModel.safeParse({
            gitUrl: "git@github.com:example/repo.git",
            gitBranch: "",
            buildMethod: "AUTOMATIC",
        });

        expect(result.success).toBe(false);
    });
});

describe("appDockerfileDetectionZodModel", () => {
    it("requires a selected Git branch before Dockerfile detection", () => {
        const result = appDockerfileDetectionZodModel.safeParse({
            sourceType: "GIT",
            gitUrl: "https://github.com/example/repo.git",
            gitBranch: "",
        });

        expect(result.success).toBe(false);
    });
});
