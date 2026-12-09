import nodemailer, { type NodemailerError } from "nodemailer";
import { isEmailDeliveryEnabled, readSmtpUrl } from "@/server/config/platform-config";
import { ServiceException } from "@/shared/model/service.exception.model";

/** Applies to each step: DNS, connecting, the greeting and every reply. */
const SMTP_TIMEOUT_MS = 10_000;
const LOOPBACK_HOSTS = ["localhost", "127.0.0.1", "[::1]"];

/**
 * A plain `smtp://` server must upgrade with STARTTLS before credentials are sent, so an attacker who
 * strips the upgrade cannot read them. Only a relay on this machine may stay unencrypted.
 */
function requiresStartTls(url: string) {
    const { protocol, hostname } = new URL(url);
    return protocol === "smtp:" && !LOOPBACK_HOSTS.includes(hostname);
}

const htmlEntities: Record<string, string> = {
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
};

export function escapeHtml(value: string): string {
    return value.replace(/[&<>"']/g, (character) => htmlEntities[character]);
}

class EmailService {
    async assertConfigured(): Promise<void> {
        if (!isEmailDeliveryEnabled()) return;
        if (!process.env.FP_EMAIL_FROM) {
            throw new ServiceException("Email isn't set up on this Fastploy yet.");
        }
    }

    async sendVerification(email: string, url: string): Promise<void> {
        await this.send(
            email,
            "Verify your Fastploy email",
            `<p>Verify your email to sign in to Fastploy.</p><p><a href="${escapeHtml(url)}">Verify email</a></p>`,
            `Verify your email to sign in to Fastploy.\n\n${url}`,
        );
    }

    async sendPasswordReset(email: string, url: string): Promise<void> {
        const notice = "The link works once and expires in one hour. If you did not ask for it, ignore this email.";
        await this.send(
            email,
            "Reset your Fastploy password",
            `<p>Choose a new password for Fastploy.</p><p><a href="${escapeHtml(url)}">Reset password</a></p><p>${notice}</p>`,
            `Choose a new password for Fastploy.\n\n${url}\n\n${notice}`,
        );
    }

    async sendPasswordChanged(email: string): Promise<void> {
        const message =
            "Your Fastploy password was changed and every session signed out. If this wasn't you, reset it now from the sign-in page.";
        await this.send(email, "Your Fastploy password was changed", `<p>${message}</p>`, message);
    }

    /** Sent instead of telling the form the address is taken. */
    async sendSignUpAttempt(email: string, signInUrl: string): Promise<void> {
        const message =
            "Someone tried to create a Fastploy account with this email, which already has one. Sign in, or choose Forgot password on the sign-in page. If this was not you, ignore this email.";
        await this.send(
            email,
            "You already have a Fastploy account",
            `<p>${message}</p><p><a href="${escapeHtml(signInUrl)}">Sign in to Fastploy</a></p>`,
            `${message}\n\n${signInUrl}`,
        );
    }

    /** Goes to the current address; approving it sends a verification link to the new one. */
    async sendEmailChangeConfirmation(email: string, newEmail: string, url: string): Promise<void> {
        const notice = "Your email does not change until you open this link and then verify the new address.";
        const ignore = "If you did not ask for this, ignore this email and consider changing your password.";
        await this.send(
            email,
            "Confirm your new Fastploy email",
            `<p>Someone asked to change your Fastploy email to ${escapeHtml(newEmail)}.</p><p><a href="${escapeHtml(url)}">Approve the change</a></p><p>${notice} ${ignore}</p>`,
            `Someone asked to change your Fastploy email to ${newEmail}.\n\n${url}\n\n${notice} ${ignore}`,
        );
    }

    async sendInvitation(email: string, organizationName: string, url: string): Promise<void> {
        const name = organizationName.replace(/[\r\n]+/g, " ").trim();
        await this.send(
            email,
            `Join ${name} on Fastploy`,
            `<p>You were invited to join ${escapeHtml(name)} on Fastploy.</p><p><a href="${escapeHtml(url)}">Accept invitation</a></p>`,
            `You were invited to join ${name} on Fastploy.\n\n${url}`,
        );
    }

    /** Stays quiet without an SMTP server; throws a ServiceException when delivery fails. */
    async send(to: string, subject: string, html: string, text: string): Promise<void> {
        const url = readSmtpUrl();
        if (!url) return;
        await this.assertConfigured();
        const transport = nodemailer.createTransport({
            url,
            requireTLS: requiresStartTls(url),
            dnsTimeout: SMTP_TIMEOUT_MS,
            connectionTimeout: SMTP_TIMEOUT_MS,
            greetingTimeout: SMTP_TIMEOUT_MS,
            socketTimeout: SMTP_TIMEOUT_MS,
        });
        try {
            await transport.sendMail({ from: process.env.FP_EMAIL_FROM, to, subject, html, text });
        } catch (error) {
            // Only the codes: the server's reply text can echo the account the credentials belong to.
            const { code, responseCode, command } = error as NodemailerError;
            console.error("Email delivery failed.", { code, responseCode, command });
            throw new ServiceException("Couldn't send the email. Try again later.");
        }
    }
}

const emailService = new EmailService();
export default emailService;
