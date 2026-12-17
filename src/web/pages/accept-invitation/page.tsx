import { IconClockFilled, IconMailFilled, IconUserFilled } from "@tabler/icons-react";
import type { OutputOf } from "@/shared/api/client";
import { appContracts } from "@/shared/contracts/app";
import { PublicBrand, PublicCard, PublicMark, PublicPage, PublicTitle } from "@/web/components/custom/public-page";
import { SwitchAccountButton } from "@/web/components/custom/switch-account-button";
import { Button } from "@/web/components/ui/button";
import { Link } from "@/web/components/ui/link";
import { useApiQuery } from "@/web/lib/api/use-api";
import { useSearchParams } from "@/web/lib/hooks/use-search-params";
import AcceptInvitationClient from "./accept-invitation-client";

type Invitation = OutputOf<typeof appContracts.getInvitation>;
type PendingInvitation = Extract<Invitation, { expired: false }>;
type Me = OutputOf<typeof appContracts.getMe>;

/**
 * Reads the signed-in account rather than a member session: someone who signed up from the invitation has no
 * Organization yet, and joins one here. The card waits for both the invitation and `/me`, so it opens in its final
 * state.
 */
export default function AcceptInvitationPage() {
    const id = useSearchParams().get("id");
    const invitation = useApiQuery(appContracts.getInvitation, { query: { id: id ?? "" } }, { enabled: !!id });
    // `/me` answers 401 to someone signed out; an account without an Organization still gets an answer.
    const me = useApiQuery(appContracts.getMe, {}, { retry: false });
    const ready = !me.isPending && (!id || !invitation.isPending);
    const footer = (
        <>
            <a href="/docs">Docs</a>
            {ready && !me.data && <a href="/auth">Sign in</a>}
        </>
    );
    return (
        <PublicPage title={ready ? titleOf(invitation.data) : undefined} footer={footer}>
            {ready && (
                <PublicCard>
                    <PublicBrand />
                    {!id || !invitation.data ? (
                        <Unusable
                            title={id ? "Invitation no longer works" : "Invitation link not valid"}
                            text={
                                id
                                    ? "This invitation was withdrawn or has already been used. Ask an admin to send a new one."
                                    : "This link has no invitation in it. Open the link from the email again."
                            }
                            signedIn={!!me.data?.organization}
                        />
                    ) : (
                        <InvitationStep id={id} invitation={invitation.data} me={me.data} />
                    )}
                </PublicCard>
            )}
        </PublicPage>
    );
}

function titleOf(invitation: Invitation | undefined) {
    if (!invitation) return "Invitation no longer works";
    return invitation.expired ? "Invitation expired" : `Join ${invitation.organizationName}`;
}

function InvitationStep({ id, invitation, me }: { id: string; invitation: Invitation; me: Me | undefined }) {
    if (invitation.expired)
        return (
            <Unusable
                title="Invitation expired"
                text="This invitation link is no longer valid or has already been used. Ask an admin to send a new invitation."
                signedIn={!!me?.organization}
            />
        );
    return <PendingStep id={id} invitation={invitation} me={me} />;
}

function PendingStep({ id, invitation, me }: { id: string; invitation: PendingInvitation; me: Me | undefined }) {
    const returnTo = `/accept-invitation?id=${encodeURIComponent(id)}`;
    const organization = invitation.organizationName;
    const invitedBy = invitation.invitedBy ?? "A teammate";
    if (!me) {
        const back = encodeURIComponent(returnTo);
        return (
            <>
                <PublicTitle
                    title={`Join ${organization}`}
                    lede={
                        <>
                            {invitedBy} invited <strong>{invitation.email}</strong> to join {organization} as{" "}
                            {article(invitation.role)} {invitation.role}. Sign in or create an account to accept.
                        </>
                    }
                />
                <div className="pb-stack">
                    <Button asChild>
                        <Link href={`/auth?callbackURL=${back}`}>Sign in to accept</Link>
                    </Button>
                    <Button variant="outline" asChild>
                        <Link href={`/auth?tab=signup&callbackURL=${back}`}>Create account</Link>
                    </Button>
                </div>
            </>
        );
    }
    const email = me.user.email;
    if (email.toLowerCase() !== invitation.email.toLowerCase())
        return (
            <>
                <PublicMark icon={IconMailFilled} tone="warn" />
                <PublicTitle
                    title="Wrong account"
                    lede={
                        <>
                            This invitation was sent to <strong>{invitation.email}</strong>, but you are signed in as{" "}
                            <strong>{email}</strong>.
                        </>
                    }
                />
                <div className="pb-stack">
                    <SwitchAccountButton returnTo={returnTo} label="Sign out and switch account" variant="default" />
                    {me.organization && (
                        <Button variant="ghost" asChild>
                            <Link href="/">Stay on {email}</Link>
                        </Button>
                    )}
                </div>
            </>
        );
    return (
        <>
            <PublicTitle
                title={`Join ${organization}`}
                lede={`${invitedBy} invited you to collaborate on ${organization}'s Projects, Compute, and Deployments.`}
            />
            <div className="pb-org-banner">
                <span className="pb-org-tile" aria-hidden="true">
                    {organization.slice(0, 1).toUpperCase()}
                </span>
                <span className="pb-org-facts">
                    <span>{organization}</span>
                    <span>
                        Role: {invitation.role} · {count(invitation.members, "teammate")} ·{" "}
                        {count(invitation.projects, "Project")}
                    </span>
                </span>
            </div>
            <div className="pb-acct-line">
                {/* The words and the email are the line's own items, so its gap sits between them as in the design. */}
                <IconUserFilled aria-hidden="true" />
                Accepting as <b>{email}</b>
            </div>
            <AcceptInvitationClient invitationId={id} />
        </>
    );
}

/** "4 teammates", "1 Project". */
function count(n: number, noun: string) {
    return `${n} ${noun}${n === 1 ? "" : "s"}`;
}

/** "an Admin", "a Member". */
function article(role: string) {
    return /^[aeiou]/i.test(role) ? "an" : "a";
}

/** An invitation that no longer works, or a link without one. */
function Unusable({ title, text, signedIn }: { title: string; text: string; signedIn: boolean }) {
    return (
        <>
            <PublicMark icon={IconClockFilled} tone="danger" />
            <PublicTitle title={title} lede={text} />
            <Button variant="outline" asChild>
                <Link href={signedIn ? "/" : "/auth"}>{signedIn ? "Back to Overview" : "Sign in"}</Link>
            </Button>
        </>
    );
}
