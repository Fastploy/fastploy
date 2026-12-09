import type { OutputOf } from "@/shared/api/client";
import type { appContracts } from "@/shared/contracts/app";
import { enumLabel } from "@/shared/utils/enum-label.utils";
import EmptyState from "@/web/components/custom/empty-state";
import PageHeader, { PageSection } from "@/web/components/custom/page-header";
import { Link } from "@/web/components/ui/link";
import { LIST_ROW_LINK, ListRow, ListRowGroup } from "@/web/components/ui/list-row";
import { StatusBadge } from "@/web/components/ui/status-badge";
import { useDateFormat } from "@/web/lib/hooks/use-date-format";
import { cn } from "@/web/lib/utils/utils";
import { AccountStatusBadge, UserSessionsTable } from "../../../operator-tables";
import { Detail, DetailList, IdValue, StateBadge } from "../../../operator-ui";
import { UserManagement } from "./user-management";

type OperatorUser = OutputOf<typeof appContracts.getOperatorUser>;

const PROVIDER_WORDS: Record<string, string> = { credential: "Email and password", github: "GitHub" };

function signInMethods(accounts: OperatorUser["accounts"]) {
    if (!accounts.length) return "None";
    return accounts.map(({ providerId }) => PROVIDER_WORDS[providerId] ?? enumLabel(providerId)).join(", ");
}

function Flag({ on, onLabel, offLabel }: { on: boolean; onLabel: string; offLabel: string }) {
    return on ? (
        <StatusBadge tone="success">{onLabel}</StatusBadge>
    ) : (
        <span className="text-muted-foreground">{offLabel}</span>
    );
}

/** One account: who they are, where they belong, their sessions, and what an operator may do about it. */
export function UserDetail({
    user,
    canManage,
    isOwner,
    isSelf,
}: {
    user: OperatorUser;
    canManage: boolean;
    isOwner: boolean;
    isSelf: boolean;
}) {
    const { formatDate } = useDateFormat();
    const deleted = Boolean(user.deletedAt);
    const named = Boolean(user.name) && user.name !== user.email;
    return (
        <>
            <PageHeader
                title={deleted ? "Deleted account" : named ? user.name : user.email}
                status={<AccountStatusBadge banned={user.banned} deleted={deleted} />}
                description={deleted ? "Only an anonymous record remains for the audit log." : named && user.email}
            />
            <PageSection title="Details">
                <DetailList>
                    <Detail label="User ID" value={<IdValue id={user.id} label="User ID" />} />
                    <Detail label="Platform role" value={user.role === "user" ? "None" : enumLabel(user.role)} />
                    <Detail
                        label="Email"
                        value={<Flag on={user.emailVerified} onLabel="Verified" offLabel="Not verified" />}
                    />
                    <Detail
                        label="Two-factor"
                        value={<Flag on={Boolean(user.twoFactorEnabled)} onLabel="On" offLabel="Off" />}
                    />
                    <Detail label="Sign-in methods" value={signInMethods(user.accounts)} />
                    <Detail label="Joined" value={formatDate(user.createdAt)} />
                </DetailList>
            </PageSection>
            <PageSection title="Organizations">
                {user.members.length ? (
                    <ListRowGroup>
                        {user.members.map(({ id, role, organization }) => (
                            <ListRow key={id} interactive className="relative">
                                <div className="min-w-0 flex-1">
                                    <Link
                                        href={`/operator/organizations/${organization.id}`}
                                        className={cn("block truncate text-label-14", LIST_ROW_LINK)}
                                    >
                                        {organization.name}
                                    </Link>
                                    <p className="truncate font-mono text-copy-13 text-muted-foreground">
                                        {organization.slug}
                                    </p>
                                </div>
                                {organization.platformStatus !== "ACTIVE" && (
                                    <StateBadge status={organization.platformStatus} />
                                )}
                                <StatusBadge tone="neutral" className="shrink-0">
                                    {enumLabel(role)}
                                </StatusBadge>
                            </ListRow>
                        ))}
                    </ListRowGroup>
                ) : (
                    <EmptyState size="sm" title="Not in any Organization" />
                )}
            </PageSection>
            {/* The service returns only sessions that haven't expired, as every session count does. */}
            <PageSection title="Active sessions">
                {user.sessions.length ? (
                    <UserSessionsTable data={user.sessions} />
                ) : (
                    <EmptyState size="sm" title="No active sessions" />
                )}
            </PageSection>
            {!deleted && (canManage || isOwner) && (
                <PageSection title="Manage">
                    <UserManagement
                        user={{
                            id: user.id,
                            email: user.email,
                            banned: user.banned,
                            emailVerified: user.emailVerified,
                            twoFactorEnabled: Boolean(user.twoFactorEnabled),
                            sessions: user.sessions.length,
                        }}
                        canManage={canManage}
                        isOwner={isOwner}
                        isSelf={isSelf}
                    />
                </PageSection>
            )}
        </>
    );
}
