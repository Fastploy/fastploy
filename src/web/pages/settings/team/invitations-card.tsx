import { appContracts } from "@/shared/contracts/app";
import type { TeamInvitation } from "@/shared/contracts/app/team";
import { Button } from "@/web/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/web/components/ui/card";
import { ListRow, ListRowGroup } from "@/web/components/ui/list-row";
import { StatusBadge } from "@/web/components/ui/status-badge";
import { useApiMutation } from "@/web/lib/api/use-api";
import { useDateFormat } from "@/web/lib/hooks/use-date-format";
import { usePagedItems } from "@/web/lib/hooks/use-paged-items";
import { useConfirmDialog } from "@/web/lib/states/zustand.states";
import { Actions } from "@/web/lib/utils/actions.utils";
import { Toast } from "@/web/lib/utils/toast.utils";

export default function InvitationsCard({ invitations }: { invitations: TeamInvitation[] }) {
    const openDialog = useConfirmDialog((state) => state.openConfirmDialog);
    const { formatDate } = useDateFormat();
    const paged = usePagedItems(invitations);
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
        <Card className="mt-4">
            <CardHeader>
                <CardTitle>Invitations</CardTitle>
            </CardHeader>
            <CardContent className="space-y-3">
                <ListRowGroup>
                    {paged.items.map((invitation) => (
                        <ListRow key={invitation.id} className="flex-wrap" data-invitation>
                            <p className="min-w-0 flex-1 truncate text-label-14">{invitation.email}</p>
                            <StatusBadge>{invitation.access}</StatusBadge>
                            {invitation.expired && <StatusBadge tone="warning">Expired</StatusBadge>}
                            <span className="text-label-13 text-muted-foreground">
                                {invitation.expired ? "Expired on " : "Expires "}
                                {formatDate(invitation.expiresAt)}
                            </span>
                            {invitation.link && (
                                <a
                                    className="text-label-13 text-muted-foreground underline underline-offset-4 hover:text-foreground"
                                    href={invitation.link}
                                >
                                    Invitation link
                                </a>
                            )}
                            <Button variant="ghost" size="sm" onClick={Actions.handler(() => resend(invitation))}>
                                Resend
                            </Button>
                            <Button variant="ghost" size="sm" onClick={Actions.handler(() => revoke(invitation))}>
                                {invitation.expired ? "Remove" : "Revoke"}
                            </Button>
                        </ListRow>
                    ))}
                </ListRowGroup>
                {paged.pager}
            </CardContent>
        </Card>
    );
}
