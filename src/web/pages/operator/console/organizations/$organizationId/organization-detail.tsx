import type { OutputOf } from "@/shared/api/client";
import type { appContracts } from "@/shared/contracts/app";
import PageHeader, { PageSection } from "@/web/components/custom/page-header";
import { useDateFormat } from "@/web/lib/hooks/use-date-format";
import { ConsoleNotice, Detail, DetailList, IdValue, StateBadge } from "../../../operator-ui";
import { OrganizationMembers, OrganizationStateAction } from "./organization-members";

type Organization = OutputOf<typeof appContracts.getOperatorOrganization>;

/** One Organization: who is in it and what it owns, with suspension at the top for those who may. */
export function OrganizationDetail({ organization, canManage }: { organization: Organization; canManage: boolean }) {
    const { formatDate, formatDateTime } = useDateFormat();
    const counts = organization.counts;
    return (
        <>
            <PageHeader
                title={organization.name}
                status={<StateBadge status={organization.platformStatus} />}
                description={
                    <>
                        <span className="font-mono">{organization.slug}</span> · Created{" "}
                        {formatDate(organization.createdAt)}
                    </>
                }
                actions={
                    canManage && (
                        <OrganizationStateAction
                            organization={{
                                id: organization.id,
                                name: organization.name,
                                platformStatus: organization.platformStatus,
                            }}
                        />
                    )
                }
            />
            {organization.platformStatus === "SUSPENDED" && (
                <ConsoleNotice>
                    Suspended{organization.suspendedAt ? ` since ${formatDateTime(organization.suspendedAt)}` : ""}:{" "}
                    {organization.suspendedReason || "no reason recorded"}
                </ConsoleNotice>
            )}
            <PageSection title="Details">
                <DetailList>
                    <Detail label="Organization ID" value={<IdValue id={organization.id} label="Organization ID" />} />
                    <Detail label="Members" value={counts.members} />
                    <Detail label="Compute" value={counts.compute} />
                    <Detail label="Projects" value={counts.projects} />
                    <Detail label="Environments" value={counts.environments} />
                    <Detail label="API keys" value={counts.restApiKeys} />
                </DetailList>
            </PageSection>
            <PageSection title="Members">
                <OrganizationMembers data={organization.members} canManage={canManage} />
            </PageSection>
        </>
    );
}
