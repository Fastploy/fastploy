import { IconMailFilled } from "@tabler/icons-react";
import { appContracts } from "@/shared/contracts/app";
import BreadcrumbSetter from "@/web/components/breadcrumbs-setter";
import EmptyState from "@/web/components/custom/empty-state";
import { useApiQuery } from "@/web/lib/api/use-api";
import { ConsoleHead, ConsoleSection } from "../../console-ui";
import { OperatorQuery } from "../../operator-query";
import { InviteOperatorDialog, PlatformInvitationsTable, PlatformTeamTable } from "../../operator-tables";
import { useOperatorAccess } from "../../use-operator-access";

/**
 * Platform team: who can open this console and as what. Only a platform owner invites, changes a role, removes access
 * or revokes an invitation. An invitation is a one-time link the owner sends themselves.
 */
export default function OperatorTeamPage() {
    const { isOwner, userId } = useOperatorAccess();
    const team = useApiQuery(appContracts.getOperatorTeam);
    return (
        <>
            <BreadcrumbSetter items={[{ name: "Platform console", url: "/operator" }, { name: "Platform team" }]} />
            <ConsoleHead
                title="Platform team"
                count={team.data ? team.data.members.length : undefined}
                actions={isOwner && <InviteOperatorDialog />}
            />
            <OperatorQuery query={team}>
                {(data) => (
                    <>
                        <PlatformTeamTable isOwner={isOwner} currentUserId={userId} data={data.members} />
                        <ConsoleSection title="Invitations" count={data.invitations.length || undefined}>
                            {data.invitations.length === 0 ? (
                                <EmptyState icon={IconMailFilled} size="sm" title="No invitations yet" />
                            ) : (
                                <PlatformInvitationsTable canRevoke={isOwner} data={data.invitations} />
                            )}
                        </ConsoleSection>
                    </>
                )}
            </OperatorQuery>
        </>
    );
}
