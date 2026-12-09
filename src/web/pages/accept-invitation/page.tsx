import type { OutputOf } from "@/shared/api/client";
import { appContracts } from "@/shared/contracts/app";
import CenteredPage from "@/web/components/custom/centered-page";
import FastployLogo from "@/web/components/custom/fastploy-logo";
import { SwitchAccountButton } from "@/web/components/custom/switch-account-button";
import { Card, CardContent } from "@/web/components/ui/card";
import { Link } from "@/web/components/ui/link";
import { useApiQuery } from "@/web/lib/api/use-api";
import { useSearchParams } from "@/web/lib/hooks/use-search-params";
import AcceptInvitationClient from "./accept-invitation-client";

type Invitation = OutputOf<typeof appContracts.getInvitation>;

/**
 * Reads the signed-in account rather than a member session: someone who signed up from the invitation has no
 * Organization yet, and joins one here.
 */
export default function AcceptInvitationPage() {
    const id = useSearchParams().get("id");
    const invitation = useApiQuery(appContracts.getInvitation, { query: { id: id ?? "" } }, { enabled: !!id });
    return (
        <CenteredPage
            mark={<FastployLogo className="size-6" />}
            title={invitation.data ? `Join ${invitation.data.organizationName}` : "Join an Organization"}
        >
            <Card className="w-full">
                <CardContent className="space-y-3 pt-6">
                    {!id ? (
                        <Notice>This invitation link isn't valid.</Notice>
                    ) : invitation.isError ? (
                        <Notice>This invitation no longer works. Ask for a new one.</Notice>
                    ) : (
                        invitation.data && <InvitationStep id={id} invitation={invitation.data} />
                    )}
                </CardContent>
            </Card>
        </CenteredPage>
    );
}

function InvitationStep({ id, invitation }: { id: string; invitation: Invitation }) {
    // `/me` answers 401 to someone signed out; an account without an Organization still gets an answer.
    const me = useApiQuery(appContracts.getMe, {}, { retry: false });
    const returnTo = `/accept-invitation?id=${encodeURIComponent(id)}`;
    if (invitation.expired)
        return (
            <Notice>
                This invitation has expired. Ask an admin of {invitation.organizationName} to send a new one.
            </Notice>
        );
    if (me.isPending) return null;
    if (!me.data)
        return (
            <Notice>
                <Link
                    className="font-medium text-foreground underline underline-offset-4"
                    href={`/auth?callbackURL=${encodeURIComponent(returnTo)}`}
                >
                    Sign in or create an account
                </Link>{" "}
                with {invitation.email} first.
            </Notice>
        );
    const email = me.data.user.email;
    if (email.toLowerCase() !== invitation.email.toLowerCase())
        return (
            <>
                <Notice>
                    This invitation is for {invitation.email}, and you're signed in as {email}.
                </Notice>
                <SwitchAccountButton returnTo={returnTo} />
            </>
        );
    return <AcceptInvitationClient invitationId={id} />;
}

function Notice({ children }: { children: React.ReactNode }) {
    return <p className="text-copy-14 text-muted-foreground">{children}</p>;
}
