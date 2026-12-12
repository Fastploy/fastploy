// Renders every email with its PreviewProps into out/email-preview/, one page each plus an index that shows them
// side by side with their subject and plain-text part, so a change to a template can be looked at before it is sent.
// `yarn emails:preview`, then open out/email-preview/index.html.
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createElement, type FunctionComponent } from "react";
import { AlertEmail } from "@/server/emails/alert-email";
import { EmailChangeEmail } from "@/server/emails/email-change-email";
import { InvitationEmail } from "@/server/emails/invitation-email";
import { PasswordChangedEmail } from "@/server/emails/password-changed-email";
import { renderEmail } from "@/server/emails/render-email";
import { ResetPasswordEmail } from "@/server/emails/reset-password-email";
import { RestartNoticeEmail } from "@/server/emails/restart-notice-email";
import { SignUpAttemptEmail } from "@/server/emails/sign-up-attempt-email";
import { VerifyEmail } from "@/server/emails/verify-email";

/** An email template with the props React Email's convention attaches for previews. */
function preview<P extends object>(name: string, subject: string, Email: FunctionComponent<P> & { PreviewProps: P }) {
    return { name, subject, element: createElement(Email, Email.PreviewProps) };
}

const ORIGIN = "https://fastploy.example";
const root = path.resolve(import.meta.dirname, "..");
const outdir = path.join(root, "out", "email-preview");

const emails = [
    preview("verify-email", "Verify your Fastploy email", VerifyEmail),
    preview("reset-password", "Reset your Fastploy password", ResetPasswordEmail),
    preview("password-changed", "Your Fastploy password was changed", PasswordChangedEmail),
    preview("sign-up-attempt", "You already have a Fastploy account", SignUpAttemptEmail),
    preview("email-change", "Confirm your new Fastploy email", EmailChangeEmail),
    preview("invitation", "Join Northwind on Fastploy", InvitationEmail),
    preview("alert", "Server offline: server-1 (Production)", AlertEmail),
    preview("restart-notice", "Planned restart: server-1 (Production)", RestartNoticeEmail),
];

const escapeHtml = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

async function main() {
    // The logo's address comes from PUBLIC_URL; the pages point it at the copy next to them instead.
    process.env.PUBLIC_URL = ORIGIN;
    mkdirSync(path.join(outdir, "brand"), { recursive: true });
    copyFileSync(
        path.join(root, "public/brand/fastploy-mark-email.png"),
        path.join(outdir, "brand/fastploy-mark-email.png"),
    );
    const sections: string[] = [];
    for (const { name, subject, element } of emails) {
        const email = await renderEmail(subject, element);
        writeFileSync(path.join(outdir, `${name}.html`), email.html.replaceAll(`${ORIGIN}/brand/`, "brand/"));
        sections.push(
            `<section><h2>${escapeHtml(email.subject)}</h2><iframe src="${name}.html"></iframe><pre>${escapeHtml(email.text)}</pre></section>`,
        );
    }
    writeFileSync(
        path.join(outdir, "index.html"),
        `<!doctype html><meta charset="utf-8"><title>Fastploy emails</title><style>body{font-family:system-ui;margin:24px;background:#eee}section{margin-bottom:40px}iframe{width:640px;height:640px;border:0;background:#fff;vertical-align:top}pre{display:inline-block;width:480px;margin-left:16px;white-space:pre-wrap;font-size:12px;vertical-align:top}</style>${sections.join("")}`,
    );
    console.log(`Wrote ${emails.length} emails to ${path.relative(root, outdir)}/index.html`);
}

void main();
