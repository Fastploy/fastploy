import * as SelectPrimitive from "@radix-ui/react-select";
import {
    IconChevronDown,
    IconSelector,
    IconUserFilled,
    IconSearchFilled as SearchIcon,
    IconTrashFilled as TrashIcon,
} from "@tabler/icons-react";
import { type ReactNode, useState } from "react";
import { toast } from "sonner";
import { appContracts } from "@/shared/contracts/app";
import type { TeamGroup, TeamMember } from "@/shared/contracts/app/team";
import { memberRemovalRefusal } from "@/shared/utils/organization-member.utils";
import { useLoadMore } from "@/web/components/custom/list-limit";
import { Avatar } from "@/web/components/ui/avatar";
import { Button } from "@/web/components/ui/button";
import { Checkbox } from "@/web/components/ui/checkbox";
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuLabel,
    DropdownMenuTrigger,
} from "@/web/components/ui/dropdown-menu";
import { HelpHint } from "@/web/components/ui/help-hint";
import { Select, SelectContent, SelectItem } from "@/web/components/ui/select";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/web/components/ui/tooltip";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { useApiMutation } from "@/web/lib/api/use-api";
import { useDateFormat } from "@/web/lib/hooks/use-date-format";
import { useConfirmDialog } from "@/web/lib/states/zustand.states";
import { Actions } from "@/web/lib/utils/actions.utils";
import { Toast } from "@/web/lib/utils/toast.utils";
import { accessLabel, accessOptions, currentAccess } from "./access.utils";
import { type MemberSort, membersLabel, nextMemberSort, shownMembers } from "./users-table.utils";

/** A member's name, or nothing for an account that still has its email as its name. */
function displayName(member: TeamMember) {
    return member.name && member.name !== member.email ? member.name : undefined;
}

/** Someone whose access this person may change or whom they may remove: not the Owner, and not themself. */
const selectable = (member: TeamMember, session: { email: string }) =>
    member.organizationRole !== "owner" && member.email !== session.email;

/**
 * Every member: who they are, their access as a picker (fixed for the Owner and for the signed-in person), when they
 * joined, and removing them. Members can be picked to change their access or remove them together, filtered by
 * access, and sorted by any column.
 */
export default function UsersTable({
    users,
    userGroups,
    session,
    query = "",
    access = "",
}: {
    users: TeamMember[];
    userGroups: TeamGroup[];
    /** The signed-in person, who is never offered changes to their own access. */
    session: { email: string };
    /** The search above the table. */
    query?: string;
    /** The access filter above the table, or "" for everyone. */
    access?: string;
}) {
    const openDialog = useConfirmDialog((state) => state.openConfirmDialog);
    const { formatDate } = useDateFormat();
    const remove = useApiMutation(appContracts.removeMember, { problems: "caller" });
    const save = useApiMutation(appContracts.saveMember, { problems: "caller" });
    const [sort, setSort] = useState<MemberSort>(null);
    const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
    const shown = shownMembers(users, { query, access, sort });
    const paged = useLoadMore(shown);
    // Someone removed, or filtered out, is no longer picked.
    const selected = shown.filter((member) => picked.has(member.id));
    const choosable = shown.filter((member) => selectable(member, session));
    const allPicked = choosable.length > 0 && choosable.every((member) => picked.has(member.id));

    const pick = (member: TeamMember, on: boolean) =>
        setPicked((current) => {
            const next = new Set(current);
            if (on) next.add(member.id);
            else next.delete(member.id);
            return next;
        });
    const pickAll = (on: boolean) => setPicked(new Set(on ? choosable.map((member) => member.id) : []));

    const removeMember = async (user: TeamMember) => {
        const name = displayName(user) ?? user.email;
        const confirm = await openDialog({
            title: `Remove ${name}?`,
            description: "They lose access to this Organization. Their API keys stop working.",
            okButton: "Remove",
            destructive: true,
        });
        if (confirm)
            await Toast.fromMutation(
                () => remove.mutateAsync({ params: { memberId: user.memberId } }),
                "Member removed",
                "Removing member…",
            );
    };
    const changeAccess = (user: TeamMember, next: string) =>
        Toast.fromMutation(
            () => save.mutateAsync({ body: { id: user.id, email: user.email, access: next } }),
            "Access changed",
            "Changing access…",
        );

    return (
        <div>
            {selected.length > 0 && (
                <BulkBar
                    selected={selected}
                    groups={userGroups}
                    session={session}
                    onDone={() => setPicked(new Set())}
                />
            )}
            <div className="table-wrap">
                <table className="data-table st-members">
                    <thead>
                        <tr>
                            <th className="st-c-pick">
                                <Checkbox
                                    aria-label="Pick every member shown"
                                    checked={allPicked ? true : selected.length > 0 ? "indeterminate" : false}
                                    disabled={choosable.length === 0}
                                    onCheckedChange={(on) => pickAll(on === true)}
                                />
                            </th>
                            <SortHead column="member" sort={sort} onSort={setSort}>
                                Member
                            </SortHead>
                            <SortHead
                                column="access"
                                sort={sort}
                                onSort={setSort}
                                help={
                                    <HelpHint label="About access">
                                        Admin can do everything, including Compute, Domains, Integrations and the Team.
                                        Member reads and deploys every Project. A group has its own permissions.
                                    </HelpHint>
                                }
                            >
                                Access
                            </SortHead>
                            <SortHead column="joined" sort={sort} onSort={setSort}>
                                Joined
                            </SortHead>
                            <th className="st-c-actions">
                                <span className="sr-only">Actions</span>
                            </th>
                        </tr>
                    </thead>
                    <tbody>
                        {paged.items.map((user) => {
                            const self = user.email === session.email;
                            const name = displayName(user);
                            return (
                                <tr key={user.id} data-picked={picked.has(user.id) || undefined}>
                                    <td className="st-c-pick">
                                        {selectable(user, session) && (
                                            <Checkbox
                                                aria-label={`Pick ${name ?? user.email}`}
                                                checked={picked.has(user.id)}
                                                onCheckedChange={(on) => pick(user, on === true)}
                                            />
                                        )}
                                    </td>
                                    <td className="st-c-who">
                                        <div className="st-member">
                                            <Avatar name={name ?? user.email} size="lg" />
                                            <div className="stack-2">
                                                <span>
                                                    {name ?? user.email}
                                                    {self && <span className="st-you">You</span>}
                                                </span>
                                                <span>{name ? user.email : "No name yet"}</span>
                                            </div>
                                        </div>
                                    </td>
                                    <td className="st-c-role">
                                        {user.organizationRole === "owner" || self ? (
                                            <FixedAccess member={user} self={self} />
                                        ) : (
                                            <AccessPicker
                                                member={user}
                                                groups={userGroups}
                                                onChange={(next) => void changeAccess(user, next)}
                                            />
                                        )}
                                    </td>
                                    <td className="st-c-joined whitespace-nowrap text-ink-3">
                                        {formatDate(user.createdAt)}
                                    </td>
                                    <td className="st-c-actions st-actions-cell">
                                        {!memberRemovalRefusal(user, session) && (
                                            <div className="row-actions">
                                                <Button
                                                    variant="ghost"
                                                    size="icon-sm"
                                                    onClick={Actions.handler(() => removeMember(user))}
                                                    aria-label={`Remove ${user.email}`}
                                                >
                                                    <TrashIcon />
                                                </Button>
                                            </div>
                                        )}
                                    </td>
                                </tr>
                            );
                        })}
                        {shown.length === 0 && (
                            <tr className="st-none-row">
                                <td colSpan={5}>
                                    <div className="empty st-team-none">
                                        <SearchIcon aria-hidden className="size-[18px] text-ink-4" />
                                        <p>
                                            {query.trim()
                                                ? `No member's name or email holds “${query.trim()}”.`
                                                : "No member has this access."}
                                        </p>
                                    </div>
                                </td>
                            </tr>
                        )}
                    </tbody>
                </table>
                {paged.foot}
            </div>
        </div>
    );
}

/** A column's heading as a button that sorts by it: ascending, then descending, then as the Team lists them. */
const HEAD_CLASS = { member: "st-c-who", access: "st-c-role", joined: "st-c-joined" } as const;

function SortHead({
    column,
    sort,
    onSort,
    help,
    children,
}: {
    column: NonNullable<MemberSort>["key"];
    sort: MemberSort;
    onSort: (sort: MemberSort) => void;
    /** A help dot after the heading, outside the sort button. */
    help?: ReactNode;
    children: ReactNode;
}) {
    const dir = sort?.key === column ? sort.dir : undefined;
    return (
        <th className={HEAD_CLASS[column]} aria-sort={dir === 1 ? "ascending" : dir === -1 ? "descending" : undefined}>
            {/* The sort button reaches 6px past its text, so the help dot keeps a finger's room from it. */}
            <span className="inline-flex items-center gap-3">
                <button
                    type="button"
                    className="st-sort focus-visible:focus-ring"
                    onClick={() => onSort(nextMemberSort(sort, column))}
                >
                    {children}
                    <IconChevronDown aria-hidden className="st-sort-icon" />
                </button>
                {help}
            </span>
        </th>
    );
}

/** What can be done to the picked members together: give them one access, or remove them. */
function BulkBar({
    selected,
    groups,
    session,
    onDone,
}: {
    selected: TeamMember[];
    groups: TeamGroup[];
    session: { email: string };
    onDone: () => void;
}) {
    const openDialog = useConfirmDialog((state) => state.openConfirmDialog);
    const setAccess = useApiMutation(appContracts.setMembersAccess, { problems: "caller" });
    const remove = useApiMutation(appContracts.removeMember, { problems: "caller" });
    const removable = selected.filter((member) => !memberRemovalRefusal(member, session));

    const giveAccess = async (access: string, label: string) => {
        const changed = await Toast.fromMutation(
            async () => {
                await setAccess.mutateAsync({ body: { userIds: selected.map((member) => member.id), access } });
                return true;
            },
            `${membersLabel(selected.length)} now ${label}`,
            "Changing access…",
        );
        if (changed) onDone();
    };

    const removeSelected = async () => {
        const confirm = await openDialog({
            title: `Remove ${membersLabel(removable.length)}?`,
            description: "They lose access to this Organization. Their API keys stop working.",
            okButton: "Remove",
            destructive: true,
        });
        if (!confirm) return;
        let removed = 0;
        for (const member of removable) {
            try {
                // react-doctor-disable-next-line react-doctor/async-await-in-loop -- removal stops at the first member that fails, so the rest stay picked.
                await remove.mutateAsync({ params: { memberId: member.memberId } });
                removed++;
            } catch (error) {
                toast.error(presentFailure(error).summary);
                break;
            }
        }
        if (removed > 0) toast.success(`${membersLabel(removed)} removed`);
        if (removed === removable.length) onDone();
    };

    return (
        <div className="st-bulk" role="toolbar" aria-label="Picked members">
            <span className="st-bulk-count" aria-live="polite">
                {membersLabel(selected.length)} picked
            </span>
            <DropdownMenu>
                <DropdownMenuTrigger asChild>
                    <Button size="sm" variant="outline">
                        <IconUserFilled aria-hidden />
                        Change access
                        <IconChevronDown aria-hidden />
                    </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start" className="min-w-48">
                    <DropdownMenuLabel>Give them</DropdownMenuLabel>
                    {accessOptions(groups).map(([access, label]) => (
                        <DropdownMenuItem key={access} onClick={Actions.handler(() => giveAccess(access, label))}>
                            {label}
                        </DropdownMenuItem>
                    ))}
                </DropdownMenuContent>
            </DropdownMenu>
            {removable.length > 0 && (
                <Button size="sm" variant="destructive" onClick={Actions.handler(removeSelected)}>
                    <TrashIcon aria-hidden />
                    {removable.length === selected.length ? "Remove" : `Remove ${membersLabel(removable.length)}`}
                </Button>
            )}
            <Button size="sm" variant="ghost" className="ml-auto" onClick={onDone}>
                Clear
            </Button>
        </div>
    );
}

/** The Owner's access, and the signed-in person's own, which nobody changes here. */
function FixedAccess({ member, self }: { member: TeamMember; self: boolean }) {
    return (
        <Tooltip>
            <TooltipTrigger asChild>
                <button type="button" className="st-role-fixed focus-visible:focus-ring">
                    {accessLabel(member)}
                </button>
            </TooltipTrigger>
            <TooltipContent>
                {member.organizationRole === "owner" ? "The Owner keeps full access." : ""}
                {self ? " You can't change your own access." : ""}
            </TooltipContent>
        </Tooltip>
    );
}

/** A member's access as a picker: Admin, Member, then the groups. Choosing one saves it. */
function AccessPicker({
    member,
    groups,
    onChange,
}: {
    member: TeamMember;
    groups: TeamGroup[];
    onChange: (access: string) => void;
}) {
    const options = accessOptions(groups);
    const value = currentAccess(member);
    const [fixed, custom] = [options.slice(0, 2), options.slice(2)];
    return (
        <Select value={value} onValueChange={(next) => next !== value && onChange(next)}>
            <SelectPrimitive.Trigger
                aria-label={`Access of ${member.email}: ${accessLabel(member)}`}
                className="picker focus-visible:focus-ring"
            >
                <span className="picker-value">{accessLabel(member)}</span>
                <IconSelector aria-hidden />
            </SelectPrimitive.Trigger>
            <SelectContent className="min-w-48">
                {fixed.map(([access, label]) => (
                    <SelectItem key={access} value={access}>
                        {label}
                    </SelectItem>
                ))}
                {custom.length > 0 && (
                    <SelectPrimitive.Group>
                        <SelectPrimitive.Label className="menu-label">Groups</SelectPrimitive.Label>
                        {custom.map(([access, label]) => (
                            <SelectItem key={access} value={access}>
                                {label}
                            </SelectItem>
                        ))}
                    </SelectPrimitive.Group>
                )}
            </SelectContent>
        </Select>
    );
}
