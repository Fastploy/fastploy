import { EmailButton, EmailLayout, EmailText } from "./email-layout";

export function InvitationEmail({ organizationName, url }: { organizationName: string; url: string }) {
    return (
        <EmailLayout
            preview={`You were invited to join ${organizationName} on Fastploy.`}
            heading={`Join ${organizationName}`}
        >
            <EmailText>You were invited to join {organizationName} on Fastploy.</EmailText>
            <EmailText>This invitation works for 48 hours.</EmailText>
            <EmailButton href={url}>Accept invitation</EmailButton>
        </EmailLayout>
    );
}

InvitationEmail.PreviewProps = {
    organizationName: "Northwind",
    url: "https://fastploy.example/accept-invitation/preview",
};
