import { signInRedirect } from "./sign-in-redirect";

const headers = (cookie?: string) => new Headers(cookie ? { cookie } : {});

describe("signInRedirect", () => {
    it("sends a visitor without a session cookie to sign-in", () => {
        expect(signInRedirect("/", headers())).toBe("/auth");
    });

    it.each(["better-auth.session_token=token", "__Secure-better-auth.session_token=token"])(
        "lets a visitor with a session cookie through to the page (%s)",
        (cookie) => expect(signInRedirect("/projects", headers(cookie))).toBeUndefined(),
    );

    it("returns a visitor to the page they asked for once they have signed in", () => {
        expect(signInRedirect("/device?code=ABCD-1234", headers())).toBe(
            "/auth?callbackURL=%2Fdevice%3Fcode%3DABCD-1234",
        );
    });

    it("guards every dashboard page, and leaves sign-in and the pages reached before a session alone", () => {
        for (const path of ["/projects", "/settings/general", "/operator/users", "/operator/claim", "/alerts"])
            expect(signInRedirect(path, headers()), path).toBeDefined();
        for (const path of ["/auth", "/auth/forgot-password", "/accept-invitation", "/route-auth?app=a", "/docs/cli"])
            expect(signInRedirect(path, headers()), path).toBeUndefined();
    });
});
