import { IconMailFilled as MailIcon } from "@tabler/icons-react";
import { appContracts } from "@/shared/contracts/app";
import type { TeamInvitation } from "@/shared/contracts/app/team";
import { CopyButton } from "@/web/components/custom/copy-button";
import { useShowAll } from "@/web/components/custom/list-limit";
import { Button } from "@/web/components/ui/button";
import { useApiMutation } from "@/web/lib/api/use-api";
import { useDateFormat } from "@/web/lib/hooks/use-date-format";
import { useConfirmDialog } from "@/web/lib/states/zustand.states";
import { Actions } from "@/web/lib/utils/actions.utils";
import { Toast } from "@/web/lib/utils/toast.utils";

/** Invitations not yet accepted: who, with what access, until when; send again, or revoke (remove once expired). */
export default function InvitationsCard({ invitations }: { invitations: TeamInvitation[] }) {
    const openDialog = useConfirmDialog((state) => state.openConfirmDialog);
    const { formatDate } = useDateFormat();
    const paged = useShowAll(invitations, { limit: 5, noun: "invitations" });
    const revokeInvitation = useApiMutation(appContracts.revokeInvitation, { problems: "caller" });
    const resendInvitation = useApiMutation(appContracts.resendInvitation, { problems: "caller" });
    if (invitations.length === 0) return null;

    const revoke = async (invitation: TeamInvitation) => {
        const confirm = await openDialog(
            invitation.expired
                ? {
                      title: `Remove the expired invitation for ${invitation.email}?`,
                      description: "You can invite them again at any time.",
                      okButton: "Remove",
                      destructive: true,
                  }
                : {
                      title: `Revoke the invitation for ${invitation.email}?`,
                      description: "The link in their email stops working.",
                      okButton: "Revoke",
                      destructive: true,
                  },
        );
        const done = invitation.expired ? "Invitation removed" : "Invitation revoked";
        if (confirm)
            await Toast.fromMutation(
                () => revokeInvitation.mutateAsync({ params: { invitationId: invitation.id } }),
                done,
            );
    };
    const resend = (invitation: TeamInvitation) =>
        Toast.fromMutation(
            () => resendInvitation.mutateAsync({ params: { invitationId: invitation.id } }),
            "Invitation sent",
            "Sending invitation…",
        );

    return (
        <section className="st-section" aria-labelledby="invitations-heading">
            <div className="section-head">
                <h2 id="invitations-heading">Invitations</h2>
                <span className="count">{invitations.length}</span>
            </div>
            <div className="list-group">
                {paged.items.map((invitation) => (
                    <div key={invitation.id} className="row st-invite-row" data-invitation>
                        <span className="st-invite-mark" aria-hidden="true">
                            <MailIcon />
                        </span>
                        <div className="stack-2 grow">
                            <span className="truncate">{invitation.email}</span>
                            <span className="truncate">
                                {invitation.access} · {invitation.expired ? "Expired on " : "Expires "}
                                {formatDate(invitation.expiresAt)}
                            </span>
                        </div>
                        {invitation.expired && <span className="chip chip-warn">Expired</span>}
                        <div className="row-actions">
                            {invitation.link && !invitation.expired && (
                                <CopyButton value={invitation.link} label="invitation link" />
                            )}
                            <Button variant="ghost" size="sm" onClick={Actions.handler(() => resend(invitation))}>
                                Resend
                            </Button>
                            <Button variant="ghost" size="sm" onClick={Actions.handler(() => revoke(invitation))}>
                                {invitation.expired ? "Remove" : "Revoke"}
                            </Button>
                        </div>
                    </div>
                ))}
                {paged.more}
            </div>
        </section>
    );
}
