import { isConfiguredSource, isGitSource } from "./git-source.utils";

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
