import { authenticatedHttpsGitUrl } from "./git-url.utils";

describe("authenticatedHttpsGitUrl", () => {
    it("encodes credentials so they cannot alter the Git URL", () => {
        expect(authenticatedHttpsGitUrl("https://git.example.com/team/app.git", "user@example.com", "a@b:c/d")).toBe(
            "https://user%40example.com:a%40b%3Ac%2Fd@git.example.com/team/app.git",
        );
    });

    it("rejects non-HTTPS authenticated URLs", () => {
        expect(() => authenticatedHttpsGitUrl("http://git.example.com/team/app.git", "user", "token")).toThrow(
            "must use HTTPS",
        );
    });
});

import { assertGitCredentialDestination } from "./git-url.utils";

describe("Git credential destination binding", () => {
    it.each([
        "https://attacker.test/repo.git",
        "https://git.example.com:444/repo.git",
        "http://git.example.com/repo.git",
        "https://git.example.com@attacker.test/repo.git",
    ])("rejects %s", (url) => {
        expect(() => assertGitCredentialDestination(url, "git.example.com")).toThrow();
    });
    it("accepts canonical case and default HTTPS port", () => {
        expect(() =>
            assertGitCredentialDestination("https://GIT.EXAMPLE.COM:443/team/app.git", "git.example.com"),
        ).not.toThrow();
    });
    it("requires configured custom port", () => {
        expect(() =>
            assertGitCredentialDestination("https://git.example.com:8443/team/app.git", "git.example.com:8443"),
        ).not.toThrow();
    });
});
