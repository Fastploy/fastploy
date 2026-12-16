import type { OutputOf } from "@/shared/api/client";
import type { appContracts } from "@/shared/contracts/app";
import { Avatar } from "@/web/components/ui/avatar";
import { useDateFormat } from "@/web/lib/hooks/use-date-format";
import { ConsoleHead, ConsoleSection, IdKv, Kv, OrganizationState } from "../../../console-ui";
import { ConsoleNotice } from "../../../operator-ui";
import { OrganizationMembers, OrganizationStateAction } from "./organization-members";

type Organization = OutputOf<typeof appContracts.getOperatorOrganization>;

/** One Organization: who is in it and what it owns, with suspension at the top for those who may. */
export function OrganizationDetail({ organization, canManage }: { organization: Organization; canManage: boolean }) {
    const { formatDate, formatDateTime } = useDateFormat();
    const counts = organization.counts;
    const suspended = organization.platformStatus === "SUSPENDED";
    return (
        <>
            <ConsoleHead
                lead={<Avatar name={organization.name} className="xl op-org" />}
                title={
                    <>
                        <span className="truncate">{organization.name}</span>{" "}
                        <OrganizationState status={organization.platformStatus} reason={organization.suspendedReason} />
                    </>
                }
                sub={
                    <>
                        <span className="mono">{organization.slug}</span>
                        <span className="op-sep">·</span>Created {formatDate(organization.createdAt)}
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
            {suspended && (
                <ConsoleNotice>
                    {organization.suspendedAt
                        ? `Suspended since ${formatDateTime(organization.suspendedAt)}: ${organization.suspendedReason || "no reason recorded"}`
                        : `Suspended: ${organization.suspendedReason || "no reason recorded"}`}
                </ConsoleNotice>
            )}
            <div className="op-cols">
                <div className="op-col">
                    <ConsoleSection title="Members" count={organization.members.length}>
                        <OrganizationMembers data={organization.members} canManage={canManage} />
                    </ConsoleSection>
                </div>
                <aside className="op-col">
                    <ConsoleSection title="Details">
                        <div className="list-group">
                            <IdKv label="Organization ID" id={organization.id} />
                            <Kv label="Members" value={counts.members} />
                            <Kv
                                label="Compute"
                                value={counts.compute}
                                href={`/operator/computes?q=${encodeURIComponent(organization.name)}`}
                            />
                            <Kv label="Projects" value={counts.projects} />
                            <Kv label="Environments" value={counts.environments} />
                            <Kv label="API keys" value={counts.restApiKeys} />
                        </div>
                    </ConsoleSection>
                </aside>
            </div>
        </>
    );
}
