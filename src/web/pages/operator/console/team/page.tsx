import { appContracts } from "@/shared/contracts/app";
import BreadcrumbSetter from "@/web/components/breadcrumbs-setter";
import EmptyState from "@/web/components/custom/empty-state";
import PageHeader, { PageSection, PageShell } from "@/web/components/custom/page-header";
import { useApiQuery } from "@/web/lib/api/use-api";
import { OperatorQuery } from "../../operator-query";
import { InviteOperatorDialog, PlatformInvitationsTable, PlatformTeamTable } from "../../operator-tables";
import { useOperatorAccess } from "../../use-operator-access";

export default function OperatorTeamPage() {
    const { isOwner, userId } = useOperatorAccess();
    const team = useApiQuery(appContracts.getOperatorTeam);
    return (
        <PageShell>
            <BreadcrumbSetter items={[{ name: "Platform console", url: "/operator" }, { name: "Platform team" }]} />
            <PageHeader title="Platform team" actions={isOwner && <InviteOperatorDialog />} />
            <OperatorQuery query={team}>
                {(data) => (
                    <>
                        <PlatformTeamTable isOwner={isOwner} currentUserId={userId} data={data.members} />
                        <PageSection title="Invitations">
                            {data.invitations.length === 0 ? (
                                <EmptyState size="sm" title="No invitations yet" />
                            ) : (
                                <PlatformInvitationsTable canRevoke={isOwner} data={data.invitations} />
                            )}
                        </PageSection>
                    </>
                )}
            </OperatorQuery>
        </PageShell>
    );
}
