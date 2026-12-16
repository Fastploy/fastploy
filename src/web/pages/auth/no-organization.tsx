import { appContracts } from "@/shared/contracts/app";
import { ProductIcon } from "@/web/components/custom/product-icons";
import { PublicCard, PublicFooter, PublicMark, PublicPage, PublicTitle } from "@/web/components/custom/public-page";
import { SwitchAccountButton } from "@/web/components/custom/switch-account-button";
import { Button } from "@/web/components/ui/button";
import { Link } from "@/web/components/ui/link";
import { useApiQuery } from "@/web/lib/api/use-api";
import CreateOrganizationForm from "./create-organization-form";

/**
 * Someone signed in who belongs to no active Organization, such as an invited person who signed up and has not
 * accepted yet. Every other page sends them back to sign-in, so this one says where to go.
 */
export default function NoOrganization({ email }: { email: string }) {
    const { data: invitations } = useApiQuery(appContracts.listOwnInvitations);
    return (
        <PublicPage title={invitations && "No Organization yet"} width="narrow" footer={<PublicFooter />}>
            {invitations && (
                <PublicCard>
                    <PublicMark icon={ProductIcon.team} />
                    <PublicTitle
                        title="No Organization yet"
                        lede={
                            invitations.length > 0
                                ? `Signed in as ${email}. Accept an invitation to join its Organization.`
                                : `Signed in as ${email}. Ask an admin of the Organization you work with to invite you, or create your own.`
                        }
                    />
                    <div className="pb-stack">
                        {invitations.map((invitation) => (
                            <Button key={invitation.id} size="lg" asChild>
                                <Link href={`/accept-invitation?id=${encodeURIComponent(invitation.id)}`}>
                                    Join {invitation.organizationName}
                                </Link>
                            </Button>
                        ))}
                        {invitations.length === 0 && <CreateOrganizationForm />}
                        <SwitchAccountButton returnTo="/" size="lg" />
                    </div>
                </PublicCard>
            )}
        </PublicPage>
    );
}
