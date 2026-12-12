import { landOnSignIn } from "./verification-link.utils";

const base = "https://fastploy.example/api/auth/verify-email?token=abc.def";

it("sends the link from a sign-in before verifying to sign-in, not to the Overview", () => {
    const link = new URL(landOnSignIn(`${base}&callbackURL=%2F`));
    expect(link.searchParams.get("token")).toBe("abc.def");
    expect(link.searchParams.get("callbackURL")).toBe("/auth?verified=1");
});

it("keeps where sign-up was going, such as an invitation", () => {
    const link = new URL(landOnSignIn(`${base}&callbackURL=${encodeURIComponent("/accept-invitation?id=inv-1")}`));
    expect(link.searchParams.get("callbackURL")).toBe("/auth?verified=1&callbackURL=%2Faccept-invitation%3Fid%3Dinv-1");
});

it("never lands on another site", () => {
    const link = new URL(landOnSignIn(`${base}&callbackURL=${encodeURIComponent("https://evil.test/")}`));
    expect(link.searchParams.get("callbackURL")).toBe("/auth?verified=1");
});
