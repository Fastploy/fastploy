import { base32 } from "@better-auth/utils/base32";
import { createOTP } from "@better-auth/utils/otp";
import { createPrismaTestContext } from "@/__tests__/prisma-test.utils";
import userService from "@/server/auth/user.service";

vi.mock("nodemailer", () => ({
    default: { createTransport: () => ({ sendMail: async () => ({}) }) },
}));

const base = "https://fastploy.example.com";
const password = "a-long-enough-password-1234";

/** The browser between the pages' Better Auth client and the API: its cookies and its address. */
const browser = vi.hoisted(() => {
    const cookies = new Map<string, string>();
    let ip = 1;
    const state = {
        send: async (_request: Request): Promise<Response> => {
            throw new Error("Better Auth has not loaded yet.");
        },
        cookies,
        forget: () => cookies.clear(),
        moveAddress: () => {
            ip += 1;
        },
        fetch: async (url: string | URL | Request, init?: RequestInit) => {
            const headers = new Headers(init?.headers);
            headers.set("origin", "https://fastploy.example.com");
            headers.set("x-real-ip", `198.51.100.${ip}`);
            headers.set("cookie", [...cookies].map(([name, value]) => `${name}=${value}`).join("; "));
            const response = await state.send(new Request(url, { ...init, headers }));
            for (const cookie of response.headers.getSetCookie()) {
                const [pair = "", ...attributes] = cookie.split(";");
                const [name = "", ...value] = pair.split("=");
                if (attributes.some((attribute) => /^\s*max-age=0$/i.test(attribute))) cookies.delete(name);
                else cookies.set(name, value.join("="));
            }
            return response;
        },
    };
    return state;
});

vi.mock("@/web/lib/auth-client", async () => {
    const { createAuthClient } = await import("better-auth/client");
    const { organizationClient, twoFactorClient } = await import("better-auth/client/plugins");
    return {
        authClient: createAuthClient({
            baseURL: "https://fastploy.example.com",
            plugins: [twoFactorClient(), organizationClient()],
            fetchOptions: { customFetchImpl: browser.fetch },
        }),
    };
});

import { signInWithAuthenticatorCode, signInWithBackupCode } from "@/web/pages/auth/second-factor.utils";
import { enrollAuthenticator, turnOffTwoFactor } from "@/web/pages/settings/account/two-factor.utils";

const WRONG_OR_USED = "That backup code is wrong or already used. Try another one.";

describe("Two-factor authentication through the pages' client and Better Auth on PostgreSQL", () => {
    const ctx = createPrismaTestContext("two-factor");
    let authClient: typeof import("@/web/lib/auth-client").authClient;

    beforeAll(async () => {
        vi.stubEnv("PUBLIC_URL", base);
        vi.stubEnv("BETTER_AUTH_SECRET", "a-long-isolated-better-auth-testing-secret-123456");
        vi.stubEnv("FP_SMTP_URL", "smtp://smtp.example.com:587");
        vi.stubEnv("FP_EMAIL_FROM", "Fastploy <accounts@example.com>");
        // Better Auth binds the Prisma client on import, so it loads after the test database is in place.
        browser.send = (await import("@/api/raw/auth")).handleAuthRequest;
        ({ authClient } = await import("@/web/lib/auth-client"));
    });
    afterAll(() => vi.unstubAllEnvs());
    beforeEach(() => {
        browser.forget();
        browser.moveAddress();
    });

    const twoFactorOf = async (userId: string) =>
        (await ctx.getDataAccess().client.user.findUniqueOrThrow({ where: { id: userId } })).twoFactorEnabled;

    /** The URI holds the secret in base32; an authenticator app decodes it first. */
    function appCode(totpURI: string) {
        const secret = new TextDecoder().decode(base32.decode(new URL(totpURI).searchParams.get("secret") ?? ""));
        return createOTP(secret).totp();
    }

    async function enterPassword(email: string) {
        browser.forget();
        browser.moveAddress();
        const { data, error } = await authClient.signIn.email({ email, password });
        expect(error).toBeNull();
        return data;
    }

    async function withAuthenticator(email: string) {
        const { user } = await userService.registerUser(email, password, { emailVerified: true });
        await enterPassword(email);
        const enrollment = await enrollAuthenticator(password);
        await signInWithAuthenticatorCode(await appCode(enrollment.totpURI));
        expect(await twoFactorOf(user.id)).toBe(true);
        return { user, enrollment };
    }

    const signedInAs = async () => (await authClient.getSession()).data?.user.email;

    it("signs in with a backup code in place of the authenticator, once", async () => {
        const email = "ada@example.com";
        const { enrollment } = await withAuthenticator(email);
        const [first = "", second = ""] = enrollment.backupCodes;

        expect(await enterPassword(email)).toMatchObject({ twoFactorRedirect: true });
        expect(await signedInAs()).toBeUndefined();
        await expect(signInWithBackupCode("wrong-codes")).rejects.toThrow(WRONG_OR_USED);
        await signInWithBackupCode(first);
        expect(await signedInAs()).toBe(email);

        await enterPassword(email);
        await expect(signInWithBackupCode(first)).rejects.toThrow(WRONG_OR_USED);
        expect(await signedInAs()).toBeUndefined();
        await signInWithBackupCode(second);
        expect(await signedInAs()).toBe(email);
    });

    it("lets only one of two sign-ins that race with the same backup code through", async () => {
        const email = "race@example.com";
        const { enrollment, user } = await withAuthenticator(email);
        const [code = ""] = enrollment.backupCodes;
        await enterPassword(email);
        const before = await ctx.getDataAccess().client.session.count({ where: { userId: user.id } });

        const results = await Promise.allSettled([signInWithBackupCode(code), signInWithBackupCode(code)]);
        expect(results.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
        expect(await ctx.getDataAccess().client.session.count({ where: { userId: user.id } })).toBe(before + 1);
    });

    it.each([
        ["an authenticator code", signInWithAuthenticatorCode, "000000"],
        ["a backup code", signInWithBackupCode, "wrong-codes"],
    ])("refuses the 4th try of %s from one address in 10 seconds", async (_what, signIn, wrong) => {
        await withAuthenticator("limited@example.com");
        await enterPassword("limited@example.com");
        const refusals: string[] = [];
        for (let attempt = 1; attempt <= 4; attempt += 1)
            refusals.push(await signIn(wrong).then(String, (error: Error) => error.message));
        expect(refusals.slice(0, 3).join()).not.toContain("Too many requests");
        expect(refusals[3]).toContain("Too many requests");
    });

    it("replaces the authenticator: off until the new code is entered, then only the new one works", async () => {
        const email = "replace@example.com";
        const { user, enrollment: old } = await withAuthenticator(email);

        await expect(enrollAuthenticator(password)).rejects.toThrow("TOTP is already enabled");
        await expect(turnOffTwoFactor("not-the-password-1234")).rejects.toThrow("Invalid password");
        expect(await twoFactorOf(user.id)).toBe(true);

        await turnOffTwoFactor(password);
        const replacement = await enrollAuthenticator(password);
        // Someone who closes the dialog here signs in with the password alone, as the settings say.
        expect(await twoFactorOf(user.id)).toBe(false);
        expect(await signedInAs()).toBe(email);

        await signInWithAuthenticatorCode(await appCode(replacement.totpURI));
        expect(await twoFactorOf(user.id)).toBe(true);

        await enterPassword(email);
        await expect(signInWithBackupCode(old.backupCodes[0] ?? "")).rejects.toThrow(WRONG_OR_USED);
        await signInWithBackupCode(replacement.backupCodes[0] ?? "");
        expect(await signedInAs()).toBe(email);
    });

    it("starts over after a replacement someone left halfway", async () => {
        const { user } = await withAuthenticator("halfway@example.com");
        await turnOffTwoFactor(password);
        await enrollAuthenticator(password);
        await turnOffTwoFactor(password);
        const { totpURI } = await enrollAuthenticator(password);
        await signInWithAuthenticatorCode(await appCode(totpURI));
        expect(await twoFactorOf(user.id)).toBe(true);
    });
});
