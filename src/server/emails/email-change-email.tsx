import { EmailButton, EmailLayout, EmailText } from "./email-layout";

/** Goes to the current address; approving it sends a verification link to the new one. */
export function EmailChangeEmail({ newEmail, url }: { newEmail: string; url: string }) {
    return (
        <EmailLayout
            preview={`Approve changing your Fastploy email to ${newEmail}.`}
            heading="Confirm your new email"
            footer="If you did not ask for this, ignore this email and consider changing your password."
        >
            <EmailText>Someone asked to change your Fastploy email to {newEmail}.</EmailText>
            <EmailButton href={url}>Approve the change</EmailButton>
            <EmailText>Your email does not change until you open this link and then verify the new address.</EmailText>
        </EmailLayout>
    );
}

EmailChangeEmail.PreviewProps = {
    newEmail: "new@example.com",
    url: "https://fastploy.example/api/auth/verify-email?token=preview",
};
