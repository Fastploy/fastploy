import { EmailLayout, EmailText } from "./email-layout";

export function PasswordChangedEmail() {
    return (
        <EmailLayout preview="Your Fastploy password was changed." heading="Your password was changed">
            <EmailText>
                Your Fastploy password was changed and every session signed out. If this wasn't you, reset it now from
                the sign-in page.
            </EmailText>
        </EmailLayout>
    );
}

PasswordChangedEmail.PreviewProps = {};
