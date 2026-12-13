import { gitCommitUrl, isConfiguredSource, isGitSource } from "./git-source.utils";

it("tells Git sources from images", () => {
    expect(["GITHUB", "GIT", "GIT_SSH"].every(isGitSource)).toBe(true);
    expect(isGitSource("CONTAINER")).toBe(false);
});

it("counts a source as configured once it names a repository and branch, or an image", () => {
    expect(isConfiguredSource({ sourceType: "GIT", gitUrl: "https://git.example/shop", gitBranch: "main" })).toBe(true);
    expect(isConfiguredSource({ sourceType: "GITHUB", gitUrl: "https://github.com/a/b", gitBranch: " " })).toBe(false);
    expect(isConfiguredSource({ sourceType: "CONTAINER", containerImageSource: "nginx:1.29" })).toBe(true);
    expect(isConfiguredSource({ sourceType: "CONTAINER", containerImageSource: null })).toBe(false);
    expect(isConfiguredSource({ sourceType: "POSTGRES" })).toBe(false);
});

describe("gitCommitUrl", () => {
    const sha = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
    it("links a commit of a repository on GitHub, by its GitHub App selection or its address", () => {
        const page = `https://github.com/acme/web/commit/${sha}`;
        expect(gitCommitUrl({ githubRepositoryOwner: "acme", githubRepositoryName: "web" }, sha)).toBe(page);
        expect(gitCommitUrl({ gitUrl: "https://github.com/acme/web.git" }, sha)).toBe(page);
        expect(gitCommitUrl({ gitUrl: "git@github.com:acme/web.git" }, sha)).toBe(page);
    });
    it("links nothing on another host", () => {
        expect(gitCommitUrl({ gitUrl: "https://git.example.com/acme/web.git" }, sha)).toBeUndefined();
        expect(gitCommitUrl({}, sha)).toBeUndefined();
    });
});
