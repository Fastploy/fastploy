import nodemailer, { type NodemailerError } from "nodemailer";
import { isEmailDeliveryEnabled, readSmtpUrl } from "@/server/config/platform-config";
import { ServiceException } from "@/shared/model/service.exception.model";
import { EmailChangeEmail } from "../emails/email-change-email";
import { InvitationEmail } from "../emails/invitation-email";
import { PasswordChangedEmail } from "../emails/password-changed-email";
import { type RenderedEmail, renderEmail } from "../emails/render-email";
import { ResetPasswordEmail } from "../emails/reset-password-email";
import { SignUpAttemptEmail } from "../emails/sign-up-attempt-email";
import { VerifyEmail } from "../emails/verify-email";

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

class EmailService {
    async assertConfigured(): Promise<void> {
        if (!isEmailDeliveryEnabled()) return;
        if (!process.env.FP_EMAIL_FROM) {
            throw new ServiceException("Email isn't set up on this Fastploy yet.");
        }
    }

    async sendVerification(email: string, url: string): Promise<void> {
        await this.send(email, await renderEmail("Verify your Fastploy email", <VerifyEmail url={url} />));
    }

    async sendPasswordReset(email: string, url: string): Promise<void> {
        await this.send(email, await renderEmail("Reset your Fastploy password", <ResetPasswordEmail url={url} />));
    }

    async sendPasswordChanged(email: string): Promise<void> {
        await this.send(email, await renderEmail("Your Fastploy password was changed", <PasswordChangedEmail />));
    }

    async sendSignUpAttempt(email: string, signInUrl: string): Promise<void> {
        await this.send(
            email,
            await renderEmail("You already have a Fastploy account", <SignUpAttemptEmail signInUrl={signInUrl} />),
        );
    }

    async sendEmailChangeConfirmation(email: string, newEmail: string, url: string): Promise<void> {
        await this.send(
            email,
            await renderEmail("Confirm your new Fastploy email", <EmailChangeEmail newEmail={newEmail} url={url} />),
        );
    }

    async sendInvitation(email: string, organizationName: string, url: string): Promise<void> {
        const name = organizationName.replace(/[\r\n]+/g, " ").trim();
        await this.send(
            email,
            await renderEmail(`Join ${name} on Fastploy`, <InvitationEmail organizationName={name} url={url} />),
        );
    }

    /** Stays quiet without an SMTP server; throws a ServiceException when delivery fails. */
    async send(to: string, { subject, html, text }: RenderedEmail): Promise<void> {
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
