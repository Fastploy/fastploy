import nodemailer from "nodemailer";
import emailService from "./email.service";

const mocks = vi.hoisted(() => ({ sendMail: vi.fn() }));
vi.mock("nodemailer", () => ({ default: { createTransport: vi.fn(() => ({ sendMail: mocks.sendMail })) } }));

const smtpUrl = "smtps://mailer:secret-password@smtp.example.com:465";

describe("Email delivery", () => {
    beforeEach(() => {
        vi.stubEnv("NODE_ENV", "production");
        vi.stubEnv("FP_SMTP_URL", smtpUrl);
        vi.stubEnv("FP_EMAIL_FROM", "Fastploy <verify@example.com>");
        mocks.sendMail.mockReset().mockResolvedValue({ messageId: "captured" });
        vi.mocked(nodemailer.createTransport).mockClear();
    });
    afterEach(() => {
        vi.unstubAllEnvs();
        vi.restoreAllMocks();
    });
    it("stays quiet when no SMTP server is configured, because there is nothing to send with", async () => {
        vi.stubEnv("FP_SMTP_URL", "");
        await emailService.sendVerification("owner@example.com", "https://example.com/verify");
        expect(nodemailer.createTransport).not.toHaveBeenCalled();
    });
    it("does not ask for a sender while delivery is off", async () => {
        vi.stubEnv("FP_SMTP_URL", "");
        vi.stubEnv("FP_EMAIL_FROM", "");
        await expect(emailService.assertConfigured()).resolves.toBeUndefined();
    });
    it("reports an SMTP server without a sender address instead of sending a rejected message", async () => {
        vi.stubEnv("FP_EMAIL_FROM", "");
        await expect(emailService.sendVerification("owner@example.com", "https://example.com/verify")).rejects.toThrow(
            "Email isn't set up on this Fastploy yet.",
        );
        expect(mocks.sendMail).not.toHaveBeenCalled();
    });
    it("refuses an SMTP URL with another scheme before connecting anywhere", async () => {
        vi.stubEnv("FP_SMTP_URL", "https://mailer:secret-password@smtp.example.com");
        await expect(emailService.sendVerification("owner@example.com", "https://example.com/verify")).rejects.toThrow(
            /^FP_SMTP_URL must be an smtp:\/\/ or smtps:\/\/ URL\.$/,
        );
        expect(nodemailer.createTransport).not.toHaveBeenCalled();
    });
    it("sends the verification link through the configured SMTP server with ten-second timeouts", async () => {
        await emailService.sendVerification("owner@example.com", "https://example.com/verify?token=a&b");
        expect(nodemailer.createTransport).toHaveBeenCalledWith({
            url: smtpUrl,
            requireTLS: false,
            dnsTimeout: 10_000,
            connectionTimeout: 10_000,
            greetingTimeout: 10_000,
            socketTimeout: 10_000,
        });
        expect(mocks.sendMail).toHaveBeenCalledWith({
            from: "Fastploy <verify@example.com>",
            to: "owner@example.com",
            subject: "Verify your Fastploy email",
            html: '<p>Verify your email to sign in to Fastploy.</p><p><a href="https://example.com/verify?token=a&amp;b">Verify email</a></p>',
            text: "Verify your email to sign in to Fastploy.\n\nhttps://example.com/verify?token=a&b",
        });
    });
    it.each([
        ["smtp://mailer:secret@smtp.example.com:587", true],
        ["smtp://127.0.0.1:1025", false],
        ["smtp://localhost:1025", false],
        ["smtp://[::1]:1025", false],
    ])("requires STARTTLS for %s unless the relay is on this machine", async (url, requireTLS) => {
        vi.stubEnv("FP_SMTP_URL", url);
        await emailService.sendVerification("owner@example.com", "https://example.com/verify");
        expect(nodemailer.createTransport).toHaveBeenCalledWith(expect.objectContaining({ url, requireTLS }));
    });
    it("escapes Organization names and links while preserving the text invitation URL", async () => {
        await emailService.sendInvitation(
            "owner@example.com",
            "<img src=x>\r\nOrganization",
            'https://example.com/invite?id=1&next="x"',
        );
        const message = mocks.sendMail.mock.calls[0][0];
        expect(message.to).toBe("owner@example.com");
        expect(message.subject).toBe("Join <img src=x> Organization on Fastploy");
        expect(message.html).toContain("&lt;img src=x&gt;");
        expect(message.html).toContain("&amp;next=&quot;x&quot;");
        expect(message.html).not.toContain("<img src=x>");
        expect(message.text).toBe(
            'You were invited to join <img src=x> Organization on Fastploy.\n\nhttps://example.com/invite?id=1&next="x"',
        );
    });
    it("sends an escaped reset link that says it works once and expires in an hour", async () => {
        await emailService.sendPasswordReset("owner@example.com", 'https://example.com/auth/reset-password#token=a&"b');
        const message = mocks.sendMail.mock.calls[0][0];
        expect(message).toMatchObject({ to: "owner@example.com", subject: "Reset your Fastploy password" });
        expect(message.html).toContain('href="https://example.com/auth/reset-password#token=a&amp;&quot;b"');
        expect(message.text).toBe(
            'Choose a new password for Fastploy.\n\nhttps://example.com/auth/reset-password#token=a&"b\n\nThe link works once and expires in one hour. If you did not ask for it, ignore this email.',
        );
    });
    it("points a repeated sign-up to sign-in without saying more to the form", async () => {
        await emailService.sendSignUpAttempt("owner@example.com", "https://example.com/auth?x=<y>");
        const message = mocks.sendMail.mock.calls.at(-1)?.[0];
        expect(message?.subject).toBe("You already have a Fastploy account");
        expect(message?.html).toContain("https://example.com/auth?x=&lt;y&gt;");
        expect(message?.text).toContain("Forgot password");
    });

    it("tells the user their password changed and how to react if it was not them", async () => {
        await emailService.sendPasswordChanged("owner@example.com");
        const text =
            "Your Fastploy password was changed and every session signed out. If this wasn't you, reset it now from the sign-in page.";
        expect(mocks.sendMail).toHaveBeenCalledWith({
            from: "Fastploy <verify@example.com>",
            to: "owner@example.com",
            subject: "Your Fastploy password was changed",
            html: `<p>${text}</p>`,
            text,
        });
    });
    it("fails delivery on an SMTP error and logs only the error codes", async () => {
        const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
        mocks.sendMail.mockRejectedValueOnce(
            Object.assign(new Error("Invalid login: 535 mailer rejected"), {
                code: "EAUTH",
                responseCode: 535,
                command: "AUTH PLAIN",
                response: "535 mailer rejected",
            }),
        );
        await expect(emailService.sendVerification("owner@example.com", "https://example.com/verify")).rejects.toThrow(
            /^Couldn't send the email\. Try again later\.$/,
        );
        expect(log).toHaveBeenCalledWith("Email delivery failed.", {
            code: "EAUTH",
            responseCode: 535,
            command: "AUTH PLAIN",
        });
    });
});
