import { zodResolver } from "@hookform/resolvers/zod";
import {
    IconChartAreaFilled,
    IconHistory,
    IconServerFilled,
    IconSitemapFilled,
    IconCirclePlusFilled as Plus,
} from "@tabler/icons-react";
import { type ReactNode, useState } from "react";
import { useForm } from "react-hook-form";
import type * as z from "zod";
import { appContracts } from "@/shared/contracts/app";
import { type PlatformInvitationInput, platformInvitationSchema } from "@/shared/model/platform-invitation.model";
import { describeStatus, type InvitationStatus } from "@/shared/status/registry";
import { enumLabel } from "@/shared/utils/enum-label.utils";
import { PLATFORM_ROLES, type PlatformRole } from "@/shared/utils/platform-role.utils";
import { ActionFormDialog } from "@/web/components/custom/action-form-dialog";
import CopyInputField from "@/web/components/custom/copy-input-field";
import { DialogFormFooter } from "@/web/components/custom/dialog-form-footer";
import { InputFormField } from "@/web/components/custom/input-form-field";
import { ProductIcon } from "@/web/components/custom/product-icons";
import SelectFormField from "@/web/components/custom/select-form-field";
import { Button } from "@/web/components/ui/button";
import { DialogBody, DialogFooter } from "@/web/components/ui/dialog";
import { DropdownMenuItem, DropdownMenuSeparator } from "@/web/components/ui/dropdown-menu";
import { useDateFormat } from "@/web/lib/hooks/use-date-format";
import { Actions } from "@/web/lib/utils/actions.utils";
import { fmt, plural } from "./console-format";
import { type ConsoleColumn, type ConsoleFilter, ConsoleList } from "./console-list";
import {
    AccountState,
    ComputeState,
    IdCell,
    OnOff,
    OrganizationState,
    RowMenu,
    RunState,
    Tip,
    When,
} from "./console-ui";
import { accountAccessDialog, COMPUTE_STATES, computeStateOf, deviceLabel } from "./operator-tables.utils";
import { AuditAction } from "./operator-ui";
import { useAuditReason } from "./use-audit-reason";
import { useOperatorChange } from "./use-operator-change";
import { useOperatorStepUp } from "./use-operator-step-up";

const ALL_OPTION = { value: "", label: "All" };

/** A person by name when they set one, else by email; the email under a real name. */
function personName({ name, email }: { name: string; email: string }) {
    return name && name !== email ? name : email;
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

const ORGANIZATION_COLUMNS: ConsoleColumn<OperatorOrganizationRow>[] = [
    {
        key: "org",
        head: "Organization",
        sort: (item) => item.name.toLowerCase(),
        grow: true,
        phone: "title",
        cell: (item) => (
            <IdCell name={item.name} sub={item.slug} mono org href={`/operator/organizations/${item.id}`} />
        ),
    },
    {
        key: "status",
        head: "Status",
        sort: (item) => item.platformStatus,
        optional: true,
        phone: "end",
        cell: (item) => <OrganizationState status={item.platformStatus} reason={item.suspendedReason} />,
    },
    {
        key: "members",
        head: "Members",
        optional: true,
        num: true,
        sort: (item) => item.members,
        cell: (item) => fmt(item.members),
    },
    {
        key: "compute",
        head: "Compute",
        optional: true,
        num: true,
        sort: (item) => item.computes,
        cell: (item) => fmt(item.computes),
    },
    {
        key: "projects",
        head: "Projects",
        optional: true,
        num: true,
        sort: (item) => item.projects,
        cell: (item) => fmt(item.projects),
    },
    {
        key: "created",
        head: "Created",
        sort: (item) => time(item.createdAt),
        optional: true,
        cell: (item) => <When at={item.createdAt} className="op-off" />,
    },
];

export function OrganizationsTable({ data, canManage }: { data: OperatorOrganizationRow[]; canManage: boolean }) {
    const changeStatus = useOrganizationStatusChange();
    const suspended = data.filter((item) => item.platformStatus === "SUSPENDED").length;
    const filters: ConsoleFilter<OperatorOrganizationRow>[] = [
        {
            id: "status",
            label: "Status",
            options: [
                ALL_OPTION,
                { value: "active", label: "Active", count: data.length - suspended },
                { value: "suspended", label: "Suspended", count: suspended },
            ],
            test: (item, value) => (value === "suspended") === (item.platformStatus === "SUSPENDED"),
        },
    ];
    return (
        <ConsoleList
            id="organizations"
            rows={data}
            rowKey={(item) => item.id}
            label="Organizations"
            search="Search Organizations…"
            empty={{ title: "No Organizations yet", icon: IconSitemapFilled }}
            text={(item) => `${item.name} ${item.slug}`}
            filters={filters}
            columns={ORGANIZATION_COLUMNS}
            line={(item) =>
                `${plural(item.members, "member")} · ${fmt(item.computes)} Compute · ${plural(item.projects, "Project")}`
            }
            menu={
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

/** A time to sort by: newest last, and never before anything. */
const time = (at: Date | string | null) => (at ? new Date(at).getTime() : 0);

/** Active, then suspended, then deleted. */
const accountRank = (banned: boolean, deleted: boolean) => (deleted ? 2 : banned ? 1 : 0);

const roleWords = (role: string) => (role === "user" ? "" : enumLabel(role));

const USER_COLUMNS: ConsoleColumn<OperatorUserRow>[] = [
    {
        key: "user",
        head: "User",
        sort: (item) => personName(item).toLowerCase(),
        grow: true,
        phone: "title",
        cell: (item) => (
            <IdCell
                name={personName(item)}
                sub={personName(item) !== item.email ? item.email : undefined}
                href={`/operator/users/${item.id}`}
            />
        ),
    },
    {
        key: "role",
        head: "Platform role",
        sort: (item) => roleWords(item.role),
        optional: true,
        cell: (item) =>
            item.role === "user" ? (
                <span className="op-off">—</span>
            ) : (
                <span className="chip">{roleWords(item.role)}</span>
            ),
    },
    {
        key: "status",
        head: "Status",
        sort: (item) => accountRank(item.banned, Boolean(item.deletedAt)),
        optional: true,
        phone: "end",
        cell: (item) => <AccountState banned={item.banned} deleted={Boolean(item.deletedAt)} />,
    },
    {
        key: "orgs",
        head: "Organizations",
        optional: true,
        num: true,
        sort: (item) => item.memberships,
        cell: (item) => fmt(item.memberships),
    },
    {
        key: "sessions",
        head: "Active sessions",
        optional: true,
        hidden: true,
        num: true,
        sort: (item) => item.sessions,
        cell: (item) => fmt(item.sessions),
    },
    {
        key: "twofa",
        head: "2FA",
        sort: (item) => (item.twoFactorEnabled ? 1 : 0),
        optional: true,
        cell: (item) => <OnOff on={Boolean(item.twoFactorEnabled)} />,
    },
    {
        key: "joined",
        head: "Joined",
        sort: (item) => time(item.createdAt),
        optional: true,
        cell: (item) => <When at={item.createdAt} className="op-off" />,
    },
];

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
    const suspended = data.filter((item) => item.banned).length;
    const team = data.filter((item) => item.role !== "user").length;
    const filters: ConsoleFilter<OperatorUserRow>[] = [
        {
            id: "status",
            label: "Status",
            options: [
                ALL_OPTION,
                { value: "active", label: "Active", count: data.length - suspended },
                { value: "suspended", label: "Suspended", count: suspended },
            ],
            test: (item, value) => (value === "suspended") === item.banned,
        },
        {
            id: "team",
            label: "Platform role",
            options: [
                { value: "", label: "Any" },
                { value: "yes", label: "Platform team", count: team },
                { value: "no", label: "None" },
            ],
            test: (item, value) => (value === "yes") === (item.role !== "user"),
        },
    ];
    return (
        <ConsoleList
            id="users"
            rows={data}
            rowKey={(item) => item.id}
            label="Users"
            search="Search users…"
            empty={{ title: "No users yet", icon: ProductIcon.team }}
            text={(item) => `${item.name} ${item.email} ${roleWords(item.role)}`}
            filters={filters}
            columns={USER_COLUMNS}
            line={(item) =>
                [
                    roleWords(item.role),
                    plural(item.memberships, "Organization"),
                    `2FA ${item.twoFactorEnabled ? "on" : "off"}`,
                ]
                    .filter(Boolean)
                    .join(" · ")
            }
            menu={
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
    // Owners first, then operators, support and auditors; by email within a role.
    const rows = [...data].sort(
        (a, b) =>
            PLATFORM_ROLES.indexOf(a.role as PlatformRole) - PLATFORM_ROLES.indexOf(b.role as PlatformRole) ||
            a.email.localeCompare(b.email),
    );
    return (
        <ConsoleList
            id="platform-team"
            bare
            rows={rows}
            rowKey={(item) => item.id}
            label="Platform team"
            search="Search the platform team…"
            empty={{ title: "No platform team yet", icon: ProductIcon.team }}
            text={(item) => `${item.name} ${item.email}`}
            columns={[
                {
                    key: "name",
                    head: "Name",
                    sort: (item) => personName(item).toLowerCase(),
                    grow: true,
                    phone: "title",
                    cell: (item) => (
                        <IdCell
                            name={item.id === currentUserId ? `${personName(item)} · you` : personName(item)}
                            sub={personName(item) !== item.email ? item.email : undefined}
                            href={`/operator/users/${item.id}`}
                        />
                    ),
                },
                {
                    key: "role",
                    head: "Role",
                    sort: (item) => PLATFORM_ROLES.indexOf(item.role as PlatformRole),
                    cell: (item) => <span className="chip">{enumLabel(item.role)}</span>,
                },
                {
                    key: "status",
                    head: "Status",
                    sort: (item) => accountRank(item.banned, false),
                    phone: "end",
                    cell: (item) => <AccountState banned={item.banned} deleted={false} />,
                },
                {
                    key: "twofa",
                    head: "2FA",
                    sort: (item) => (item.twoFactorEnabled ? 1 : 0),
                    cell: (item) =>
                        item.twoFactorEnabled ? (
                            <OnOff on />
                        ) : (
                            <Tip
                                tip="This role needs two-factor authentication"
                                sub="Until it is on, they can only read the console"
                            >
                                <span className="chip chip-warn">Required</span>
                            </Tip>
                        ),
                },
                {
                    key: "sessions",
                    head: "Active sessions",
                    optional: true,
                    hidden: true,
                    num: true,
                    sort: (item) => item.sessions,
                    cell: (item) => fmt(item.sessions),
                },
                {
                    key: "joined",
                    head: "Joined",
                    sort: (item) => time(item.createdAt),
                    cell: (item) => <When at={item.createdAt} className="op-off" />,
                },
            ]}
            line={(item) => `${enumLabel(item.role)} · 2FA ${item.twoFactorEnabled ? "on" : "required"}`}
            menu={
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
                                  <DropdownMenuSeparator />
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

/** An invitation's state: Pending with when it expires, Accepted, or quiet once it no longer works. */
function InvitationState({ item }: { item: PlatformInvitationRow }) {
    const { formatDate } = useDateFormat();
    const status = invitationStatus(item);
    const { label } = describeStatus("invitation", status);
    if (status === "PENDING")
        return (
            <span className="inline-flex items-center gap-2">
                <span className="chip chip-accent">{label}</span>
                <span className="op-off">Expires {formatDate(item.expiresAt)}</span>
            </span>
        );
    if (status === "ACCEPTED") return <OnOff on onLabel={label} />;
    return (
        <span className="inline-flex items-center gap-2">
            <span className="status">
                <span className="dot off" aria-hidden />
                {label}
            </span>
            {status === "EXPIRED" && <span className="op-off">Expired on {formatDate(item.expiresAt)}</span>}
        </span>
    );
}

export function PlatformInvitationsTable({ data, canRevoke }: { data: PlatformInvitationRow[]; canRevoke: boolean }) {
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
        <ConsoleList
            id="platform-invitations"
            bare
            dense
            rows={data}
            rowKey={(item) => item.id}
            label="Invitations"
            search="Search invitations…"
            empty={{ title: "No invitations yet" }}
            text={(item) => item.email}
            columns={[
                {
                    key: "email",
                    head: "Email",
                    sort: (item) => item.email.toLowerCase(),
                    grow: true,
                    phone: "title",
                    cell: (item) => (
                        <span className="op-name block truncate" title={item.email}>
                            {item.email}
                        </span>
                    ),
                },
                { key: "role", head: "Role", sort: (item) => item.role, cell: (item) => enumLabel(item.role) },
                {
                    key: "status",
                    head: "Status",
                    sort: (item) => invitationStatus(item),
                    phone: "end",
                    cell: (item) => <InvitationState item={item} />,
                },
                {
                    key: "sent",
                    head: "Sent",
                    sort: (item) => time(item.createdAt),
                    cell: (item) => <When at={item.createdAt} className="op-off" />,
                },
            ]}
            line={(item) => enumLabel(item.role)}
            menu={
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
                            inputProps={{
                                type: "email",
                                autoComplete: "off",
                                spellCheck: false,
                                placeholder: "name@example.com",
                            }}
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
    const filters: ConsoleFilter<ComputeRow>[] = [
        {
            id: "status",
            label: "Status",
            options: [
                ALL_OPTION,
                ...COMPUTE_STATES.map((state) => ({
                    value: state.value,
                    label: describeStatus("compute", state.status).label,
                    count: data.filter((item) => computeStateOf(item.status) === state.value).length,
                })),
            ],
            test: (item, value) => computeStateOf(item.status) === value,
        },
    ];
    return (
        <ConsoleList
            id="computes"
            rows={data}
            rowKey={(item) => item.id}
            label="Compute"
            search="Search Compute or Organization…"
            empty={{ title: "No Compute connected", icon: IconServerFilled }}
            text={(item) => `${item.name} ${item.organizationName}`}
            filters={filters}
            columns={[
                {
                    key: "compute",
                    head: "Compute",
                    sort: (item) => item.name.toLowerCase(),
                    grow: true,
                    phone: "title",
                    cell: (item) => (
                        <div className="op-idcell">
                            <span className="mark sm">
                                <IconServerFilled aria-hidden />
                            </span>
                            <span className="op-name" title={item.name}>
                                {item.name}
                            </span>
                        </div>
                    ),
                },
                {
                    key: "org",
                    head: "Organization",
                    sort: (item) => item.organizationName.toLowerCase(),
                    optional: true,
                    cell: (item) => (
                        <span className="block max-w-72 truncate" title={item.organizationName}>
                            {item.organizationName}
                        </span>
                    ),
                },
                {
                    key: "status",
                    head: "Status",
                    sort: (item) => computeStateOf(item.status),
                    optional: true,
                    phone: "end",
                    cell: (item) => <ComputeState status={item.status} />,
                },
                {
                    key: "servers",
                    head: "Servers",
                    optional: true,
                    num: true,
                    sort: (item) => item.nodes,
                    cell: (item) => fmt(item.nodes),
                },
                {
                    key: "envs",
                    head: "Environments",
                    optional: true,
                    num: true,
                    sort: (item) => item.environments,
                    cell: (item) => fmt(item.environments),
                },
                {
                    key: "seen",
                    head: "Last seen",
                    sort: (item) => time(item.agentLastSeenAt),
                    optional: true,
                    cell: (item) => <When at={item.agentLastSeenAt} className="op-off" />,
                },
            ]}
            line={(item) => (
                <>
                    {item.organizationName} · {plural(item.nodes, "Server")} ·{" "}
                    {item.agentLastSeenAt ? (
                        <>
                            last seen <When at={item.agentLastSeenAt} />
                        </>
                    ) : (
                        "never seen"
                    )}
                </>
            )}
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

/** How each stored outcome reads in the Audit log's filter. */
const OUTCOMES = [
    { value: "done", label: "Done", test: (outcome: string) => outcome === "SUCCESS" },
    { value: "denied", label: "Denied", test: (outcome: string) => outcome === "DENIED" },
    { value: "failed", label: "Failed", test: (outcome: string) => outcome !== "SUCCESS" && outcome !== "DENIED" },
];

export function AuditTable({ data }: { data: AuditRow[] }) {
    const { formatDateTime } = useDateFormat();
    return (
        <ConsoleList
            id="audit"
            rows={data}
            rowKey={(item) => item.id}
            label="Audit log"
            search="Search the Audit log…"
            empty={{ title: "No audit events yet", icon: IconHistory }}
            text={(item) =>
                `${item.action} ${item.actorEmail ?? "System"} ${item.targetType} ${item.targetId ?? ""} ${item.reason ?? ""} ${item.outcome}`
            }
            filters={[
                {
                    id: "outcome",
                    label: "Outcome",
                    options: [
                        ALL_OPTION,
                        ...OUTCOMES.map((o) => ({
                            value: o.value,
                            label: o.label,
                            count: data.filter((item) => o.test(item.outcome)).length,
                        })),
                    ],
                    test: (item, value) => OUTCOMES.find((o) => o.value === value)?.test(item.outcome) ?? true,
                },
            ]}
            columns={[
                {
                    key: "time",
                    head: "Time",
                    sort: (item) => time(item.createdAt),
                    cell: (item) => (
                        <span className="mono op-off" title={formatDateTime(item.createdAt, true)}>
                            {formatDateTime(item.createdAt)}
                        </span>
                    ),
                },
                {
                    key: "action",
                    head: "Action",
                    sort: (item) => item.action,
                    grow: true,
                    phone: "title",
                    cell: (item) => (
                        <div className="stack-2 max-w-[520px]">
                            <AuditAction action={item.action} />
                            {item.reason && (
                                <span className="op-subline" title={item.reason}>
                                    {item.reason}
                                </span>
                            )}
                        </div>
                    ),
                },
                {
                    key: "actor",
                    head: "Actor",
                    sort: (item) => item.actorEmail ?? "",
                    optional: true,
                    cell: (item) => (
                        <div className="stack-2 max-w-60">
                            <span className="truncate" title={item.actorEmail ?? undefined}>
                                {item.actorEmail ?? "System"}
                            </span>
                            <span>{enumLabel(item.actorRole ?? "system")}</span>
                        </div>
                    ),
                },
                {
                    key: "outcome",
                    head: "Outcome",
                    sort: (item) => item.outcome,
                    optional: true,
                    phone: "end",
                    cell: (item) => <RunState status={item.outcome} />,
                },
                {
                    key: "target",
                    head: "Target",
                    sort: (item) => item.targetType,
                    optional: true,
                    cell: (item) => (
                        <div className="stack-2">
                            <span>{enumLabel(item.targetType)}</span>
                            <span className="mono">
                                {item.targetId ? (
                                    <span className="op-id-long" title={item.targetId}>
                                        {item.targetId}
                                    </span>
                                ) : (
                                    "—"
                                )}
                            </span>
                        </div>
                    ),
                },
                {
                    key: "reason",
                    head: "Reason",
                    optional: true,
                    hidden: true,
                    sort: (item) => item.reason ?? "",
                    cell: (item) => <span className="op-subline block">{item.reason || "—"}</span>,
                },
                {
                    key: "ip",
                    head: "IP",
                    optional: true,
                    hidden: true,
                    sort: (item) => item.ipAddress ?? "",
                    cell: (item) => <span className="mono op-off">{item.ipAddress || "—"}</span>,
                },
            ]}
            line={(item) => (
                <>
                    {item.actorEmail ?? "System"} · <When at={item.createdAt} />
                </>
            )}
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
const triggerWords = (trigger: string) => TRIGGER_WORDS[trigger] ?? enumLabel(trigger);

export function OperationsTable({
    data,
    pager,
}: {
    data: OperationRow[];
    pager?: { text: string; actions?: ReactNode };
}) {
    const kinds = [...new Set(data.map((item) => item.kind))];
    const states = [...new Set(data.map((item) => describeStatus("operator", item.status).label))];
    return (
        <ConsoleList
            id="operations"
            rows={data}
            rowKey={(item) => item.id}
            label="Operations"
            search="Search these operations…"
            empty={{ title: "No operations yet", icon: IconChartAreaFilled }}
            text={(item) =>
                `${item.kind} ${item.resource} ${item.organization} ${describeStatus("operator", item.status).label} ${triggerWords(item.trigger)} ${item.errorMessage ?? ""}`
            }
            filters={[
                {
                    id: "type",
                    label: "Type",
                    options: [ALL_OPTION, ...kinds.map((kind) => ({ value: kind, label: kind }))],
                    test: (item, value) => item.kind === value,
                },
                {
                    id: "status",
                    label: "Status",
                    options: [
                        ALL_OPTION,
                        ...states.map((state) => ({
                            value: state.toLowerCase(),
                            label: state,
                            count: data.filter((item) => describeStatus("operator", item.status).label === state)
                                .length,
                        })),
                    ],
                    test: (item, value) => describeStatus("operator", item.status).label.toLowerCase() === value,
                },
            ]}
            pager={pager}
            columns={[
                { key: "type", head: "Type", sort: (item) => item.kind, optional: true, cell: (item) => item.kind },
                {
                    key: "resource",
                    head: "Resource",
                    sort: (item) => item.resource.toLowerCase(),
                    grow: true,
                    phone: "title",
                    cell: (item) => (
                        <div className="stack-2">
                            <span title={item.resourceId}>{item.resource}</span>
                            {item.errorMessage && (
                                <span className="op-err" title={item.errorMessage}>
                                    {item.errorMessage}
                                </span>
                            )}
                        </div>
                    ),
                },
                {
                    key: "org",
                    head: "Organization",
                    sort: (item) => item.organization.toLowerCase(),
                    optional: true,
                    cell: (item) => (
                        <span className="block max-w-60 truncate" title={item.organization}>
                            {item.organization}
                        </span>
                    ),
                },
                {
                    key: "status",
                    head: "Status",
                    sort: (item) => item.status,
                    optional: true,
                    phone: "end",
                    cell: (item) => <RunState status={item.status} />,
                },
                {
                    key: "trigger",
                    head: "Trigger",
                    sort: (item) => item.trigger,
                    optional: true,
                    cell: (item) => <span className="op-off">{triggerWords(item.trigger)}</span>,
                },
                {
                    key: "started",
                    head: "Started",
                    sort: (item) => time(item.createdAt),
                    optional: true,
                    cell: (item) => <When at={item.createdAt} className="op-off" />,
                },
            ]}
            line={(item) => (
                <>
                    {item.kind} · {item.organization} · {triggerWords(item.trigger)} · <When at={item.createdAt} />
                </>
            )}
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
        <ConsoleList
            id="user-sessions"
            bare
            dense
            rows={data}
            rowKey={(item) => item.id}
            label="Active sessions"
            search="Search sessions…"
            empty={{ title: "No active sessions" }}
            text={(item) => `${item.userAgent ?? ""} ${item.ipAddress ?? ""}`}
            columns={[
                {
                    key: "device",
                    head: "Device",
                    sort: (item) => deviceLabel(item.userAgent).toLowerCase(),
                    grow: true,
                    phone: "title",
                    cell: (item) => (
                        <span className="block max-w-80 truncate" title={item.userAgent ?? undefined}>
                            {deviceLabel(item.userAgent)}
                        </span>
                    ),
                },
                {
                    key: "ip",
                    head: "IP",
                    sort: (item) => item.ipAddress ?? "",
                    cell: (item) => (
                        <span className="mono block max-w-44 truncate" title={item.ipAddress ?? undefined}>
                            {item.ipAddress || "—"}
                        </span>
                    ),
                },
                {
                    key: "active",
                    head: "Last active",
                    sort: (item) => time(item.updatedAt),
                    cell: (item) => <When at={item.updatedAt} className="op-off" />,
                },
                {
                    key: "status",
                    head: "Status",
                    sort: (item) => time(item.expiresAt),
                    phone: "end",
                    cell: (item) =>
                        item.expiresAt > new Date() ? (
                            <span className="status">
                                <span className="dot ok" aria-hidden />
                                Active
                            </span>
                        ) : (
                            <span className="op-off">Expired</span>
                        ),
                },
            ]}
            line={(item) => (
                <>
                    {item.ipAddress || "—"} · <When at={item.updatedAt} />
                </>
            )}
        />
    );
}
