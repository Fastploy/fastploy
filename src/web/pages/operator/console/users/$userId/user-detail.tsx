import { IconDeviceDesktopFilled, IconSitemapFilled, IconUserFilled } from "@tabler/icons-react";
import type { OutputOf } from "@/shared/api/client";
import type { appContracts } from "@/shared/contracts/app";
import { enumLabel } from "@/shared/utils/enum-label.utils";
import EmptyState from "@/web/components/custom/empty-state";
import { Avatar } from "@/web/components/ui/avatar";
import { Link } from "@/web/components/ui/link";
import { useDateFormat } from "@/web/lib/hooks/use-date-format";
import { AccountState, ConsoleHead, ConsoleSection, IdKv, Kv, OnOff } from "../../../console-ui";
import { UserSessionsTable } from "../../../operator-tables";
import { ConsoleNotice } from "../../../operator-ui";
import { UserManagement } from "./user-management";

type OperatorUser = OutputOf<typeof appContracts.getOperatorUser>;

const PROVIDER_WORDS: Record<string, string> = { credential: "Email and password", github: "GitHub" };

function signInMethods(accounts: OperatorUser["accounts"]) {
    if (!accounts.length) return "None";
    return accounts.map(({ providerId }) => PROVIDER_WORDS[providerId] ?? enumLabel(providerId)).join(", ");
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
    const deleted = Boolean(user.deletedAt);
    return (
        <>
            <UserHead user={user} />
            {user.banned && !deleted && <ConsoleNotice>Suspended: they can't sign in.</ConsoleNotice>}
            <div className="op-cols">
                <div className="op-col">
                    <UserOrganizations members={user.members} />
                    {/* The service returns only sessions that haven't expired, as every session count does. */}
                    <ConsoleSection title="Active sessions" count={user.sessions.length || ""}>
                        {user.sessions.length ? (
                            <UserSessionsTable data={user.sessions} />
                        ) : (
                            <EmptyState size="sm" icon={IconDeviceDesktopFilled} title="No active sessions" />
                        )}
                    </ConsoleSection>
                    {!deleted && (canManage || isOwner) && (
                        <ConsoleSection title="Manage">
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
                        </ConsoleSection>
                    )}
                </div>
                <aside className="op-col">
                    <UserFacts user={user} />
                </aside>
            </div>
        </>
    );
}

/** Who the account is: its picture, name and state, and its email under them. */
function UserHead({ user }: { user: OperatorUser }) {
    const deleted = Boolean(user.deletedAt);
    const named = Boolean(user.name) && user.name !== user.email;
    const label = deleted ? "Deleted account" : named ? user.name : user.email;
    return (
        <ConsoleHead
            lead={
                deleted ? (
                    <span className="avatar xl">
                        <IconUserFilled aria-hidden />
                    </span>
                ) : (
                    <Avatar name={label} className="xl" />
                )
            }
            title={
                <>
                    <span className="truncate">{label}</span> <AccountState banned={user.banned} deleted={deleted} />
                </>
            }
            sub={deleted ? "Only an anonymous record remains for the audit log." : named && user.email}
        />
    );
}

/** The Organizations the account is a member of, with its role in each. */
function UserOrganizations({ members }: { members: OperatorUser["members"] }) {
    return (
        <ConsoleSection title="Organizations" count={members.length || ""}>
            {members.length ? (
                <div className="list-group">
                    {members.map(({ id, role, organization }) => (
                        <div key={id} className="op-person">
                            <Avatar name={organization.name} className="op-org" />
                            <div className="stack-2">
                                <Link href={`/operator/organizations/${organization.id}`}>{organization.name}</Link>
                                <span className="mono">{organization.slug}</span>
                            </div>
                            {organization.platformStatus === "SUSPENDED" && (
                                <span className="chip chip-warn">Suspended</span>
                            )}
                            <span className="chip">{enumLabel(role)}</span>
                        </div>
                    ))}
                </div>
            ) : (
                <EmptyState size="sm" icon={IconSitemapFilled} title="Not in any Organization" />
            )}
        </ConsoleSection>
    );
}

/** The account's facts: its ID, platform role, verification, two-factor, sign-in methods and when it joined. */
function UserFacts({ user }: { user: OperatorUser }) {
    const { formatDate } = useDateFormat();
    return (
        <ConsoleSection title="Details">
            <div className="list-group">
                <IdKv label="User ID" id={user.id} />
                <Kv plain label="Platform role" value={user.role === "user" ? "None" : enumLabel(user.role)} />
                <Kv
                    plain
                    label="Email"
                    value={<OnOff on={user.emailVerified} onLabel="Verified" offLabel="Not verified" />}
                />
                <Kv plain label="Two-factor" value={<OnOff on={Boolean(user.twoFactorEnabled)} />} />
                <Kv plain label="Sign-in methods" value={signInMethods(user.accounts)} />
                <Kv plain label="Joined" value={formatDate(user.createdAt)} />
            </div>
        </ConsoleSection>
    );
}
