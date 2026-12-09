import { createHash } from "node:crypto";
import { testConfirmation } from "@/__tests__/operator-confirmation.utils";
import { createPrismaTestContext } from "@/__tests__/prisma-test.utils";
import userService from "@/server/auth/user.service";
import type { PlatformSession } from "@/shared/model/platform-session.model";

const mail = vi.hoisted(() => ({
    sent: [] as Array<{ to: string; subject: string; text: string }>,
    failed: [] as string[],
    fail: false,
}));
vi.mock("nodemailer", () => ({
    default: {
        createTransport: () => ({
            sendMail: async (message: { to: string; subject: string; text: string }) => {
                if (!mail.fail) return mail.sent.push(message);
                mail.failed.push(message.to);
                throw Object.assign(new Error("535 rejected mailer@example.com"), { code: "EAUTH", responseCode: 535 });
            },
        }),
    },
}));

const BREACHED_PASSWORD = "a-password-from-a-leak-2468";
const breachedHash = createHash("sha1").update(BREACHED_PASSWORD).digest("hex").toUpperCase();
const realFetch = globalThis.fetch;
/** Have I Been Pwned's range API, answering that only BREACHED_PASSWORD has leaked. */
async function pwnedPasswords(input: string | URL | Request, init?: RequestInit) {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.startsWith("https://api.pwnedpasswords.com/range/")) return realFetch(input, init);
    const listed = url.endsWith(breachedHash.slice(0, 5)) ? `${breachedHash.slice(5)}:42\r\n` : "";
    return new Response(`${listed}0000000000000000000000000000000000A:0`, { status: 200 });
}

const base = "https://fastploy.example.com";
const oldPassword = "the-old-password-1234";
const newPassword = "a-brand-new-password-5678";
const RESET_SUBJECT = "Reset your Fastploy password";
/** How Better Auth stores a reset token with `storeIdentifier: "hashed"`: never the token itself. */
const storedIdentifier = (token: string) => createHash("sha256").update(`reset-password:${token}`).digest("base64url");

describe("Password reset through Better Auth on PostgreSQL", () => {
    const ctx = createPrismaTestContext("password-reset");
    let auth: typeof import("@/server/auth/better-auth").auth;
    let operatorService: typeof import("@/server/platform/platform-operator.service").default;
    let nextIp = 1;

    // Better Auth binds the Prisma client on import, so it loads after the test database is in place.
    beforeAll(async () => {
        vi.stubEnv("PUBLIC_URL", base);
        vi.stubEnv("BETTER_AUTH_SECRET", "a-long-isolated-better-auth-testing-secret-123456");
        vi.stubEnv("FP_SMTP_URL", "smtp://smtp.example.com:587");
        vi.stubEnv("FP_EMAIL_FROM", "Fastploy <accounts@example.com>");
        vi.stubGlobal("fetch", pwnedPasswords);
        ({ auth } = await import("@/server/auth/better-auth"));
        operatorService = (await import("@/server/platform/platform-operator.service")).default;
    });
    afterAll(() => {
        vi.unstubAllEnvs();
        vi.unstubAllGlobals();
    });
    beforeEach(() => {
        mail.sent.length = 0;
        mail.failed.length = 0;
        mail.fail = false;
    });

    /** Each call comes from a fresh address unless one is given, so rate limits apply only where tested. */
    async function call(path: string, body?: unknown, { ip = `198.51.100.${nextIp++}`, cookie = "" } = {}) {
        const headers = { "content-type": "application/json", origin: base, "x-real-ip": ip, cookie };
        const init = body === undefined ? { headers } : { method: "POST", headers, body: JSON.stringify(body) };
        return auth.handler(new Request(`${base}/api/auth/${path}`, init));
    }
    const signIn = (email: string, password: string) => call("sign-in/email", { email, password });
    const requestReset = (email: string, ip?: string) => call("request-password-reset", { email }, { ip });

    async function resetToken(email: string) {
        const message = await vi.waitFor(() => {
            const found = mail.sent.findLast((sent) => sent.to === email && sent.subject === RESET_SUBJECT);
            if (!found) throw new Error("reset email not sent yet");
            return found;
        });
        expect(message.text).toContain(`${base}/auth/reset-password#token=`);
        return decodeURIComponent(message.text.match(/#token=(\S+)/)?.[1] ?? "");
    }

    async function register(email: string, emailVerified = true) {
        const { user } = await userService.registerUser(email, oldPassword, { emailVerified });
        return user;
    }

    it("resets through the emailed link, signs every session out and swaps the accepted password", async () => {
        const user = await register("owner@example.com");
        const signedIn = await signIn(user.email, oldPassword);
        const cookie = signedIn.headers.get("set-cookie")?.split(";")[0] ?? "";
        expect(cookie).toContain("session_token");

        const requested = await requestReset(user.email);
        expect(requested.status).toBe(200);
        const token = await resetToken(user.email);
        const stored = await ctx
            .getDataAccess()
            .client.verification.findFirstOrThrow({ where: { identifier: storedIdentifier(token) } });
        expect(stored.value).toBe(user.id);
        expect(
            await ctx.getDataAccess().client.verification.count({ where: { identifier: { contains: token } } }),
        ).toBe(0);
        const lifetime = stored.expiresAt.getTime() - Date.now();
        expect(lifetime).toBeGreaterThan(59 * 60_000);
        expect(lifetime).toBeLessThanOrEqual(60 * 60_000);

        const reset = await call("reset-password", { token, newPassword });
        expect(reset.status).toBe(200);

        expect(await ctx.getDataAccess().client.session.count({ where: { userId: user.id } })).toBe(0);
        expect(await (await call("get-session", undefined, { cookie })).json()).toBeNull();
        expect((await signIn(user.email, oldPassword)).status).toBe(401);
        const withNewPassword = await signIn(user.email, newPassword);
        expect(withNewPassword.status).toBe(200);
        expect(withNewPassword.headers.get("set-cookie")).toContain("session_token");
        await vi.waitFor(() =>
            expect(mail.sent.map((sent) => sent.subject)).toContain("Your Fastploy password was changed"),
        );

        const reused = await call("reset-password", { token, newPassword: "yet-another-password-9012" });
        expect(reused.status).toBe(400);
        expect(await reused.json()).toMatchObject({ code: "INVALID_TOKEN" });
    });

    // Better Auth spends the link before it hashes the password; the reset form screens the password first.
    it("refuses a new password found in known data breaches and keeps the old one", async () => {
        const user = await register("leaked@example.com");
        await requestReset(user.email);
        const token = await resetToken(user.email);
        const refused = await call("reset-password", { token, newPassword: BREACHED_PASSWORD });
        expect(refused.status).toBe(400);
        expect(await refused.json()).toMatchObject({ code: "PASSWORD_COMPROMISED" });
        expect((await signIn(user.email, oldPassword)).status).toBe(200);
    });

    it("answers an unknown email exactly like a known one, even when delivery fails", async () => {
        const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
        await register("known@example.com");
        const unknown = await requestReset("nobody@example.com");
        mail.fail = true;
        const failedDelivery = await requestReset("known@example.com");
        await vi.waitFor(() => expect(mail.failed).toEqual(["known@example.com"]));
        mail.fail = false;
        const known = await requestReset("known@example.com");

        const bodies = await Promise.all([unknown, failedDelivery, known].map((response) => response.text()));
        expect([unknown.status, failedDelivery.status, known.status]).toEqual([200, 200, 200]);
        expect(new Set(bodies).size).toBe(1);
        await resetToken("known@example.com");
        expect(mail.sent.map((sent) => sent.to)).toEqual(["known@example.com"]);
        expect(log).toHaveBeenCalledWith("Email delivery failed.", {
            code: "EAUTH",
            responseCode: 535,
            command: undefined,
        });
        log.mockRestore();
    });

    it("rejects an expired link and keeps the old password", async () => {
        const user = await register("late@example.com");
        await requestReset(user.email);
        const token = await resetToken(user.email);
        await ctx.getDataAccess().client.verification.updateMany({
            where: { identifier: storedIdentifier(token) },
            data: { expiresAt: new Date(Date.now() - 1_000) },
        });

        const expired = await call("reset-password", { token, newPassword });
        expect(expired.status).toBe(400);
        expect(await expired.json()).toMatchObject({ code: "INVALID_TOKEN" });
        expect((await signIn(user.email, oldPassword)).status).toBe(200);
    });

    it("voids every other outstanding link and trusted device of the user once one is used", async () => {
        const user = await register("twice@example.com");
        const other = await register("bystander@example.com");
        await requestReset(user.email);
        const first = await resetToken(user.email);
        await requestReset(user.email);
        const second = await resetToken(user.email);
        expect(second).not.toBe(first);
        await requestReset(other.email);
        const verification = ctx.getDataAccess().client.verification;
        await verification.create({
            data: {
                id: "trusted",
                identifier: "trust-device-1",
                value: user.id,
                expiresAt: new Date(Date.now() + 60_000),
            },
        });

        expect((await call("reset-password", { token: second, newPassword })).status).toBe(200);
        const stale = await call("reset-password", { token: first, newPassword: "yet-another-password-9012" });
        expect(await stale.json()).toMatchObject({ code: "INVALID_TOKEN" });
        expect((await signIn(user.email, newPassword)).status).toBe(200);
        expect(await verification.count({ where: { value: user.id } })).toBe(0);
        expect(await verification.count({ where: { value: other.id } })).toBe(1);
    });

    it("keeps two-factor authentication in front of the new password", async () => {
        const user = await register("guarded@example.com");
        await ctx.getDataAccess().client.user.update({ where: { id: user.id }, data: { twoFactorEnabled: true } });
        await ctx.getDataAccess().client.twoFactor.create({
            data: { id: "two-factor", userId: user.id, secret: "encrypted-secret", backupCodes: "encrypted-codes" },
        });
        await requestReset(user.email);
        await call("reset-password", { token: await resetToken(user.email), newPassword });

        const signedIn = await signIn(user.email, newPassword);
        expect(await signedIn.json()).toMatchObject({ twoFactorRedirect: true });
        expect(await ctx.getDataAccess().client.session.count({ where: { userId: user.id } })).toBe(0);
        expect(await ctx.getDataAccess().client.twoFactor.count({ where: { userId: user.id } })).toBe(1);
    });

    it("verifies the email of an unverified account, because the link proved the inbox", async () => {
        const user = await register("unverified@example.com", false);
        expect((await signIn(user.email, oldPassword)).status).toBe(403);
        mail.sent.length = 0;

        await requestReset(user.email);
        expect((await call("reset-password", { token: await resetToken(user.email), newPassword })).status).toBe(200);

        const refreshed = await ctx.getDataAccess().client.user.findUniqueOrThrow({ where: { id: user.id } });
        expect(refreshed.emailVerified).toBe(true);
        expect((await signIn(user.email, newPassword)).status).toBe(200);
    });

    it("limits reset requests from one address to three a minute", async () => {
        const statuses = [];
        for (let attempt = 0; attempt < 4; attempt++) {
            statuses.push((await requestReset(`limit-${attempt}@example.com`, "203.0.113.50")).status);
        }
        expect(statuses).toEqual([200, 200, 200, 429]);
    });

    it("lets an operator email a reset link and audits the request", async () => {
        const target = await register("customer@example.com");
        const operator = await register("operator@example.com");
        await ctx.getDataAccess().client.user.update({
            where: { id: operator.id },
            data: { role: "platform_operator", twoFactorEnabled: true },
        });
        const session: PlatformSession = {
            userId: operator.id,
            email: operator.email,
            name: operator.name,
            role: "platform_operator",
            twoFactorEnabled: true,
            sessionId: "operator-session",
        };

        await operatorService.sendPasswordReset(session, target.id, "Customer lost access", testConfirmation());
        const audit = await ctx.getDataAccess().client.platformAuditEvent.findFirstOrThrow({
            where: { action: "user.password_reset.send" },
        });
        expect(audit).toMatchObject({ targetId: target.id, reason: "Customer lost access" });
        expect((await call("reset-password", { token: await resetToken(target.email), newPassword })).status).toBe(200);
        expect(mail.sent.map((sent) => sent.to)).not.toContain(operator.email);
    });
});
