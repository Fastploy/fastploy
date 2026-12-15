import { zodResolver } from "@hookform/resolvers/zod";
import { IconDots as MoreHorizontal, IconPlus as Plus } from "@tabler/icons-react";
import type { ReactNode } from "react";
import { useState } from "react";
import { useForm } from "react-hook-form";
import type * as z from "zod";
import { appContracts } from "@/shared/contracts/app";
import { type PlatformInvitationInput, platformInvitationSchema } from "@/shared/model/platform-invitation.model";
import type { InvitationStatus } from "@/shared/status/registry";
import { enumLabel } from "@/shared/utils/enum-label.utils";
import { PLATFORM_ROLES, type PlatformRole } from "@/shared/utils/platform-role.utils";
import { ActionFormDialog } from "@/web/components/custom/action-form-dialog";
import CopyInputField from "@/web/components/custom/copy-input-field";
import { DialogFormFooter } from "@/web/components/custom/dialog-form-footer";
import { InputFormField } from "@/web/components/custom/input-form-field";
import { RelativeTime } from "@/web/components/custom/relative-time";
import SelectFormField from "@/web/components/custom/select-form-field";
import { SimpleDataTable } from "@/web/components/custom/simple-data-table";
import { Button } from "@/web/components/ui/button";
import { DialogBody, DialogFooter } from "@/web/components/ui/dialog";
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuTrigger,
} from "@/web/components/ui/dropdown-menu";
import { StatusBadge } from "@/web/components/ui/status-badge";
import { useDateFormat } from "@/web/lib/hooks/use-date-format";
import { Actions } from "@/web/lib/utils/actions.utils";
import { accountAccessDialog, deviceLabel } from "./operator-tables.utils";
import { AuditAction, ComputeStatusBadge, StateBadge } from "./operator-ui";
import { useAuditReason } from "./use-audit-reason";
import { useOperatorChange } from "./use-operator-change";
import { useOperatorStepUp } from "./use-operator-step-up";

const NAME = "block min-w-0 max-w-64 truncate text-label-14";
const MUTED = "text-muted-foreground";

function Muted({ children }: { children: ReactNode }) {
    return <span className={`whitespace-nowrap ${MUTED}`}>{children}</span>;
}

/**
 * A person: their name when they set one, else their email, and the email under a real name. Plain elements rather than
 * a component, so the table's search reads both.
 */
function personCell({ name, email }: { name: string; email: string }) {
    const named = Boolean(name) && name !== email;
    return (
        <div className="min-w-0 max-w-64">
            <span className={NAME} title={named ? name : email}>
                {named ? name : email}
            </span>
            {named && (
                <p className="truncate text-copy-13 text-muted-foreground" title={email}>
                    {email}
                </p>
            )}
        </div>
    );
}

/** Suspending blocks every member at once; resuming lets them back in. Both are audited. */
export function useOrganizationStatusChange() {
    const auditReason = useAuditReason();
    const setStatus = useOperatorChange(appContracts.setOrganizationStatus);
    return async (organization: { id: string; name: string; platformStatus: string }) => {
        const suspending = organization.platformStatus !== "SUSPENDED";
        const reason = await auditReason(
            {
                title: `${suspending ? "Suspend" : "Resume"} ${organization.name}?`,
                description: suspending
                    ? "Its members are signed out and can't sign in until it's resumed."
                    : "Its members can sign in again.",
                okButton: suspending ? "Suspend Organization" : "Resume Organization",
                destructive: suspending,
            },
            { action: "setOrganizationStatus", target: organization.id },
        );
        if (!reason) return false;
        await setStatus(
            {
                params: { organizationId: organization.id },
                body: { status: suspending ? "SUSPENDED" : "ACTIVE", reason },
            },
            suspending ? "Organization suspended" : "Organization resumed",
            suspending ? "Suspending…" : "Resuming…",
        );
        return true;
    };
}

interface OperatorOrganizationRow {
    id: string;
    name: string;
    slug: string;
    platformStatus: string;
    suspendedReason: string | null;
    createdAt: Date;
    members: number;
    computes: number;
    projects: number;
}

export function OrganizationsTable({ data, canManage }: { data: OperatorOrganizationRow[]; canManage: boolean }) {
    const changeStatus = useOrganizationStatusChange();
    return (
        <SimpleDataTable
            tableIdentifier="operator-organizations"
            data={data}
            columns={[
                [
                    "name",
                    "Organization",
                    true,
                    (item) => (
                        <span className={NAME} title={item.name}>
                            {item.name}
                        </span>
                    ),
                ],
                ["slug", "Slug", false, (item) => <span className="font-mono text-copy-13">{item.slug}</span>],
                ["platformStatus", "Status", true, (item) => <StateBadge status={item.platformStatus} />],
                ["members", "Members", true],
                ["computes", "Compute", true],
                ["projects", "Projects", true],
                [
                    "createdAt",
                    "Created",
                    true,
                    (item) => <RelativeTime at={item.createdAt} className="text-muted-foreground" />,
                ],
            ]}
            onItemClickLink={(item) => `/operator/organizations/${item.id}`}
            actionCol={
                canManage
                    ? (item) => (
                          <RowMenu label={`Manage ${item.name}`}>
                              <DropdownMenuItem
                                  tone={item.platformStatus === "ACTIVE" ? "destructive" : "default"}
                                  onClick={Actions.handler(() => changeStatus(item))}
                              >
                                  {item.platformStatus === "ACTIVE" ? "Suspend Organization" : "Resume Organization"}
                              </DropdownMenuItem>
                          </RowMenu>
                      )
                    : undefined
            }
            emptyTitle="No Organizations yet"
        />
    );
}

interface OperatorUserRow {
    id: string;
    email: string;
    name: string;
    role: string;
    banned: boolean;
    emailVerified: boolean;
    twoFactorEnabled: boolean | null;
    deletedAt: Date | null;
    createdAt: Date;
    memberships: number;
    sessions: number;
}

export function AccountStatusBadge({ banned, deleted }: { banned: boolean; deleted: boolean }) {
    if (deleted) return <StatusBadge tone="neutral">Deleted</StatusBadge>;
    return banned ? (
        <StatusBadge tone="destructive">Suspended</StatusBadge>
    ) : (
        <StatusBadge tone="success">Active</StatusBadge>
    );
}

export function UsersTable({
    data,
    canManage,
    currentUserId,
}: {
    data: OperatorUserRow[];
    canManage: boolean;
    /** The operator's own account, which they can't suspend. */
    currentUserId?: string;
}) {
    const auditReason = useAuditReason();
    const setBan = useOperatorChange(appContracts.setUserBan);
    const toggleBan = async (item: OperatorUserRow) => {
        const reason = await auditReason(accountAccessDialog(item.banned, item.email), {
            action: "setUserBan",
            target: item.id,
        });
        if (!reason) return;
        await setBan(
            { params: { userId: item.id }, body: { banned: !item.banned, reason } },
            item.banned ? "Account restored" : "Account suspended",
            item.banned ? "Restoring…" : "Suspending…",
        );
    };
    return (
        <SimpleDataTable
            tableIdentifier="operator-users"
            data={data}
            columns={[
                ["email", "User", true, (item) => personCell(item)],
                [
                    "role",
                    "Platform role",
                    true,
                    (item) =>
                        item.role === "user" ? (
                            <Muted>—</Muted>
                        ) : (
                            <StatusBadge tone="info">{enumLabel(item.role)}</StatusBadge>
                        ),
                ],
                [
                    "banned",
                    "Status",
                    true,
                    (item) => <AccountStatusBadge banned={item.banned} deleted={Boolean(item.deletedAt)} />,
                ],
                ["memberships", "Organizations", true],
                ["sessions", "Active sessions", false],
                [
                    "twoFactorEnabled",
                    "2FA",
                    true,
                    (item) =>
                        item.twoFactorEnabled ? <StatusBadge tone="success">On</StatusBadge> : <Muted>Off</Muted>,
                ],
                [
                    "createdAt",
                    "Joined",
                    true,
                    (item) => <RelativeTime at={item.createdAt} className="text-muted-foreground" />,
                ],
            ]}
            onItemClickLink={(item) => `/operator/users/${item.id}`}
            actionCol={
                canManage
                    ? (item) =>
                          !item.deletedAt &&
                          item.id !== currentUserId && (
                              <RowMenu label={`Manage ${item.email}`}>
                                  <DropdownMenuItem
                                      tone={item.banned ? "default" : "destructive"}
                                      onClick={Actions.handler(() => toggleBan(item))}
                                  >
                                      {item.banned ? "Restore account" : "Suspend account"}
                                  </DropdownMenuItem>
                              </RowMenu>
                          )
                    : undefined
            }
            emptyTitle="No users yet"
        />
    );
}

interface PlatformTeamRow {
    id: string;
    email: string;
    name: string;
    role: string;
    banned: boolean;
    twoFactorEnabled: boolean | null;
    createdAt: Date;
    sessions: number;
}

export function PlatformTeamTable({
    data,
    isOwner,
    currentUserId,
}: {
    data: PlatformTeamRow[];
    isOwner: boolean;
    /** The owner's own row: another owner changes their role. */
    currentUserId?: string;
}) {
    const auditReason = useAuditReason();
    const setRole = useOperatorChange(appContracts.setPlatformRole);
    const changeRole = async (item: PlatformTeamRow, role: PlatformRole | "user") => {
        const removing = role === "user";
        const reason = await auditReason(
            removing
                ? {
                      title: `Remove ${item.email} from the platform team?`,
                      description: "They lose console access and are signed out everywhere.",
                      okButton: "Remove access",
                      destructive: true,
                  }
                : {
                      title: `Make ${item.email} ${enumLabel(role).toLowerCase()}?`,
                      description: "They're signed out everywhere and sign in with the new role.",
                      okButton: "Change role",
                  },
            { action: "setPlatformRole", target: item.id },
        );
        if (!reason) return;
        await setRole(
            { params: { userId: item.id }, body: { role, reason } },
            removing ? "Platform access removed" : "Role changed",
            removing ? "Removing access…" : "Changing role…",
        );
    };
    return (
        <SimpleDataTable
            tableIdentifier="operator-team"
            data={data}
            onItemClickLink={(item) => `/operator/users/${item.id}`}
            columns={[
                ["email", "Name", true, (item) => personCell(item)],
                ["role", "Role", true, (item) => <StatusBadge tone="neutral">{enumLabel(item.role)}</StatusBadge>],
                ["banned", "Status", true, (item) => <AccountStatusBadge banned={item.banned} deleted={false} />],
                [
                    "twoFactorEnabled",
                    "2FA",
                    true,
                    (item) => (
                        <StatusBadge tone={item.twoFactorEnabled ? "success" : "warning"}>
                            {item.twoFactorEnabled ? "On" : "Required"}
                        </StatusBadge>
                    ),
                ],
                ["sessions", "Active sessions", false],
                [
                    "createdAt",
                    "Joined",
                    true,
                    (item) => <RelativeTime at={item.createdAt} className="text-muted-foreground" />,
                ],
            ]}
            actionCol={
                isOwner
                    ? (item) =>
                          item.id !== currentUserId && (
                              <RowMenu label={`Manage ${item.email}`}>
                                  {PLATFORM_ROLES.filter((role) => role !== item.role).map((role) => (
                                      <DropdownMenuItem
                                          key={role}
                                          onClick={Actions.handler(() => changeRole(item, role))}
                                      >
                                          Make {enumLabel(role).toLowerCase()}
                                      </DropdownMenuItem>
                                  ))}
                                  <DropdownMenuItem
                                      tone="destructive"
                                      onClick={Actions.handler(() => changeRole(item, "user"))}
                                  >
                                      Remove platform access
                                  </DropdownMenuItem>
                              </RowMenu>
                          )
                    : undefined
            }
            emptyTitle="No platform team yet"
        />
    );
}

interface PlatformInvitationRow {
    id: string;
    email: string;
    role: string;
    createdAt: Date;
    expiresAt: Date;
    acceptedAt: Date | null;
    revokedAt: Date | null;
}

function invitationStatus(item: PlatformInvitationRow): InvitationStatus {
    if (item.acceptedAt) return "ACCEPTED";
    if (item.revokedAt) return "REVOKED";
    return item.expiresAt <= new Date() ? "EXPIRED" : "PENDING";
}

/** When an open invitation stops working, or when a lapsed one did; a new invitation replaces it. */
function invitationExpiry(item: PlatformInvitationRow, formatDate: (date: Date) => string) {
    if (item.acceptedAt || item.revokedAt) return null;
    return `${item.expiresAt <= new Date() ? "Expired on" : "Expires"} ${formatDate(item.expiresAt)}`;
}

export function PlatformInvitationsTable({ data, canRevoke }: { data: PlatformInvitationRow[]; canRevoke: boolean }) {
    const { formatDate } = useDateFormat();
    const auditReason = useAuditReason();
    const revokeInvitation = useOperatorChange(appContracts.revokePlatformInvitation);
    const revoke = async (item: PlatformInvitationRow) => {
        const reason = await auditReason(
            {
                title: `Revoke the invitation for ${item.email}?`,
                description: "The link stops working.",
                okButton: "Revoke invitation",
                destructive: true,
            },
            { action: "revokePlatformInvitation", target: item.id },
        );
        if (!reason) return;
        await revokeInvitation(
            { params: { invitationId: item.id }, body: { reason } },
            "Invitation revoked",
            "Revoking…",
        );
    };
    return (
        <SimpleDataTable
            tableIdentifier="operator-platform-invitations"
            data={data}
            columns={[
                [
                    "email",
                    "Email",
                    true,
                    (item) => (
                        <span className="block max-w-64 truncate" title={item.email}>
                            {item.email}
                        </span>
                    ),
                ],
                ["role", "Role", true, (item) => enumLabel(item.role)],
                [
                    "expiresAt",
                    "Status",
                    true,
                    (item) => {
                        const expiry = invitationExpiry(item, formatDate);
                        return (
                            <span className="inline-flex items-center gap-2">
                                <StatusBadge object="invitation" status={invitationStatus(item)} />
                                {expiry && <Muted>{expiry}</Muted>}
                            </span>
                        );
                    },
                ],
                [
                    "createdAt",
                    "Sent",
                    true,
                    (item) => <RelativeTime at={item.createdAt} className="text-muted-foreground" />,
                ],
            ]}
            actionCol={
                canRevoke
                    ? (item) =>
                          invitationStatus(item) === "PENDING" ? (
                              <RowMenu label={`Manage the invitation for ${item.email}`}>
                                  <DropdownMenuItem tone="destructive" onClick={Actions.handler(() => revoke(item))}>
                                      Revoke invitation
                                  </DropdownMenuItem>
                              </RowMenu>
                          ) : null
                    : undefined
            }
            emptyTitle="No invitations"
        />
    );
}

const ROLE_CHOICES: [PlatformRole, string][] = PLATFORM_ROLES.map((role) => [role, enumLabel(role)]);
const NEW_INVITATION: PlatformInvitationInput = { email: "", role: "platform_support" };

export function InviteOperatorDialog() {
    const requestStepUp = useOperatorStepUp();
    const invite = useOperatorChange(appContracts.invitePlatformMember);
    const [open, setOpen] = useState(false);
    const [inviteUrl, setInviteUrl] = useState<string>();
    const form = useForm<z.input<typeof platformInvitationSchema>, unknown, PlatformInvitationInput>({
        resolver: zodResolver(platformInvitationSchema),
        defaultValues: NEW_INVITATION,
    });
    const changeOpen = (value: boolean) => {
        setOpen(value);
        if (value) return;
        form.reset(NEW_INVITATION);
        setInviteUrl(undefined);
    };
    const create = async (values: PlatformInvitationInput) => {
        if (!(await requestStepUp({ action: "invitePlatformMember", target: values.email }))) return;
        const invitation = await invite({ body: values }, "Invitation created", "Creating invitation…");
        if (invitation) setInviteUrl(invitation.url);
    };
    return (
        <ActionFormDialog
            open={open}
            onOpenChange={changeOpen}
            form={form}
            action={create}
            className="contents"
            trigger={
                <Button>
                    <Plus /> Invite operator
                </Button>
            }
            title="Invite an operator"
            description={
                inviteUrl
                    ? "Send this link privately. It works once and expires in 72 hours."
                    : "They get a one-time link that expires in 72 hours."
            }
        >
            <DialogBody className="space-y-4">
                {inviteUrl ? (
                    <CopyInputField label="Invitation link" value={inviteUrl} />
                ) : (
                    <>
                        <InputFormField
                            control={form.control}
                            name="email"
                            label="Email"
                            inputProps={{ type: "email", autoComplete: "off", spellCheck: false }}
                        />
                        <SelectFormField form={form} name="role" label="Role" values={ROLE_CHOICES} />
                    </>
                )}
            </DialogBody>
            {inviteUrl ? (
                <DialogFooter>
                    <Button type="button" onClick={() => changeOpen(false)}>
                        Done
                    </Button>
                </DialogFooter>
            ) : (
                <DialogFormFooter onCancel={() => changeOpen(false)} submitLabel="Create invitation" />
            )}
        </ActionFormDialog>
    );
}

interface ComputeRow {
    id: string;
    name: string;
    organizationName: string;
    status: string;
    nodes: number;
    environments: number;
    agentLastSeenAt: Date | null;
    createdAt: Date;
}

export function ComputesTable({ data }: { data: ComputeRow[] }) {
    return (
        <SimpleDataTable
            tableIdentifier="operator-computes"
            data={data}
            columns={[
                [
                    "name",
                    "Compute",
                    true,
                    (item) => (
                        <span className="block max-w-56 truncate text-label-14" title={item.name}>
                            {item.name}
                        </span>
                    ),
                ],
                [
                    "organizationName",
                    "Organization",
                    true,
                    (item) => (
                        <span className="block max-w-56 truncate" title={item.organizationName}>
                            {item.organizationName}
                        </span>
                    ),
                ],
                ["status", "Status", true, (item) => <ComputeStatusBadge status={item.status} />],
                ["nodes", "Servers", true],
                ["environments", "Environments", true],
                [
                    "agentLastSeenAt",
                    "Last seen",
                    true,
                    (item) => (
                        <span className="whitespace-nowrap text-muted-foreground">
                            {item.agentLastSeenAt ? <RelativeTime at={item.agentLastSeenAt} /> : "Never"}
                        </span>
                    ),
                ],
            ]}
            emptyTitle="No Compute connected"
        />
    );
}

interface AuditRow {
    id: string;
    action: string;
    actorEmail: string | null;
    actorRole: string | null;
    outcome: string;
    targetType: string;
    targetId: string | null;
    reason: string | null;
    ipAddress: string | null;
    createdAt: Date;
}

export function AuditTable({ data }: { data: AuditRow[] }) {
    const { formatDateTime } = useDateFormat();
    return (
        <SimpleDataTable
            tableIdentifier="operator-audit"
            data={data}
            columns={[
                [
                    "createdAt",
                    "Time",
                    true,
                    (item) => (
                        <span
                            className="whitespace-nowrap font-mono text-copy-13 tabular-nums text-muted-foreground"
                            title={formatDateTime(item.createdAt, true)}
                        >
                            {formatDateTime(item.createdAt)}
                        </span>
                    ),
                ],
                [
                    "action",
                    "Action",
                    true,
                    (item) => (
                        <div className="min-w-0 max-w-72">
                            <AuditAction action={item.action} />
                            {item.reason && (
                                <p className="truncate text-copy-13 text-muted-foreground" title={item.reason}>
                                    {item.reason}
                                </p>
                            )}
                        </div>
                    ),
                ],
                [
                    "actorEmail",
                    "Actor",
                    true,
                    (item) => (
                        <div className="min-w-0 max-w-48">
                            <p className="truncate" title={item.actorEmail ?? undefined}>
                                {item.actorEmail ?? "System"}
                            </p>
                            <p className="truncate text-copy-13 text-muted-foreground">
                                {enumLabel(item.actorRole ?? "system")}
                            </p>
                        </div>
                    ),
                ],
                ["outcome", "Outcome", true, (item) => <StateBadge status={item.outcome} />],
                [
                    "targetType",
                    "Target",
                    true,
                    (item) => (
                        <div className="min-w-0 max-w-40">
                            <p className="truncate">{enumLabel(item.targetType)}</p>
                            <p
                                className="truncate font-mono text-copy-13 text-muted-foreground"
                                title={item.targetId ?? undefined}
                            >
                                {item.targetId ?? "—"}
                            </p>
                        </div>
                    ),
                ],
                ["reason", "Reason", false],
                ["ipAddress", "IP", false],
            ]}
            emptyTitle="No audit events yet"
        />
    );
}

interface OperationRow {
    id: string;
    kind: string;
    /** The human name: App, Stack or backup schedule. */
    resource: string;
    /** The raw record ID, on hover for support work. */
    resourceId: string;
    organization: string;
    status: string;
    /** Why it failed, so a failed row can be acted on without reading the Compute's logs. */
    errorMessage: string | null;
    trigger: string;
    createdAt: Date;
}

/** Trigger codes in product words; the rest read fine through enumLabel. */
const TRIGGER_WORDS: Record<string, string> = { VERIFICATION: "Test restore", GITHUB: "GitHub", CLI: "CLI" };

export function OperationsTable({ data }: { data: OperationRow[] }) {
    return (
        <SimpleDataTable
            tableIdentifier="operator-operations"
            data={data}
            columns={[
                ["kind", "Type", true, (item) => <span className="whitespace-nowrap">{item.kind}</span>],
                [
                    "resource",
                    "Resource",
                    true,
                    (item) => (
                        <div className="min-w-0 max-w-64">
                            <p className="truncate" title={item.resourceId}>
                                {item.resource}
                            </p>
                            {item.errorMessage && (
                                <p className="truncate text-copy-13 text-danger" title={item.errorMessage}>
                                    {item.errorMessage}
                                </p>
                            )}
                        </div>
                    ),
                ],
                [
                    "organization",
                    "Organization",
                    true,
                    (item) => (
                        <span className="block max-w-48 truncate" title={item.organization}>
                            {item.organization}
                        </span>
                    ),
                ],
                ["status", "Status", true, (item) => <StateBadge status={item.status} />],
                ["trigger", "Trigger", true, (item) => TRIGGER_WORDS[item.trigger] ?? enumLabel(item.trigger)],
                [
                    "createdAt",
                    "Started",
                    true,
                    (item) => <RelativeTime at={item.createdAt} className="whitespace-nowrap text-muted-foreground" />,
                ],
            ]}
            emptyTitle="No operations yet"
        />
    );
}

interface SessionRow {
    id: string;
    userAgent: string | null;
    ipAddress: string | null;
    updatedAt: Date;
    expiresAt: Date;
}

export function UserSessionsTable({ data }: { data: SessionRow[] }) {
    return (
        <SimpleDataTable
            tableIdentifier="operator-user-sessions"
            data={data}
            columns={[
                [
                    "userAgent",
                    "Device",
                    true,
                    (item) => (
                        <span className="block max-w-80 truncate" title={item.userAgent ?? undefined}>
                            {deviceLabel(item.userAgent)}
                        </span>
                    ),
                ],
                [
                    "ipAddress",
                    "IP",
                    true,
                    (item) => (
                        <span
                            className="block max-w-44 truncate font-mono text-copy-13"
                            title={item.ipAddress ?? undefined}
                        >
                            {item.ipAddress || "—"}
                        </span>
                    ),
                ],
                [
                    "updatedAt",
                    "Last active",
                    true,
                    (item) => <RelativeTime at={item.updatedAt} className="text-muted-foreground" />,
                ],
                [
                    "expiresAt",
                    "Status",
                    true,
                    (item) =>
                        item.expiresAt > new Date() ? (
                            <StatusBadge tone="success">Active</StatusBadge>
                        ) : (
                            <Muted>Expired</Muted>
                        ),
                ],
            ]}
            emptyTitle="No sessions"
        />
    );
}

/** The ⋯ menu at the end of an operator table row, like every row menu in the workspace. */
function RowMenu({ label, children }: { label: string; children: ReactNode }) {
    return (
        <div className="flex justify-end">
            <DropdownMenu>
                <DropdownMenuTrigger asChild>
                    <Button variant="ghost" size="icon" aria-label={label}>
                        <MoreHorizontal />
                    </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-52">
                    {children}
                </DropdownMenuContent>
            </DropdownMenu>
        </div>
    );
}
