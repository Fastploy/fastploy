import { EmailButton, EmailLayout, EmailText } from "./email-layout";

export function VerifyEmail({ url }: { url: string }) {
    return (
        <EmailLayout
            preview="Verify your email to sign in to Fastploy."
            heading="Verify your email"
            footer="The link expires in one hour; signing in sends a new one. If you did not sign up, ignore this email."
        >
            <EmailText>Verify your email to sign in to Fastploy.</EmailText>
            <EmailButton href={url}>Verify email</EmailButton>
        </EmailLayout>
    );
}

VerifyEmail.PreviewProps = { url: "https://fastploy.example/api/auth/verify-email?token=preview" };
