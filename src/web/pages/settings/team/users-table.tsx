import * as SelectPrimitive from "@radix-ui/react-select";
import { IconSelector, IconSearch as SearchIcon, IconTrash as TrashIcon } from "@tabler/icons-react";
import { appContracts } from "@/shared/contracts/app";
import type { TeamGroup, TeamMember } from "@/shared/contracts/app/team";
import { memberRemovalRefusal } from "@/shared/utils/organization-member.utils";
import { Avatar } from "@/web/components/ui/avatar";
import { Button } from "@/web/components/ui/button";
import { HelpHint } from "@/web/components/ui/help-hint";
import { Select, SelectContent, SelectItem } from "@/web/components/ui/select";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/web/components/ui/tooltip";
import { useApiMutation } from "@/web/lib/api/use-api";
import { useDateFormat } from "@/web/lib/hooks/use-date-format";
import { usePagedItems } from "@/web/lib/hooks/use-paged-items";
import { useConfirmDialog } from "@/web/lib/states/zustand.states";
import { Actions } from "@/web/lib/utils/actions.utils";
import { Toast } from "@/web/lib/utils/toast.utils";
import { accessLabel, accessOptions, currentAccess } from "./access.utils";

/** A member's name, or nothing for an account that still has its email as its name. */
function displayName(member: TeamMember) {
    return member.name && member.name !== member.email ? member.name : undefined;
}

/** Members whose name or email holds the search. */
export function matchingMembers(members: TeamMember[], query: string) {
    const words = query.trim().toLowerCase();
    if (!words) return members;
    return members.filter(({ name, email }) => `${name} ${email}`.toLowerCase().includes(words));
}

/**
 * Every member: who they are, their access as a picker (fixed for the Owner and for the signed-in person), when they
 * joined, and removing them.
 */
export default function UsersTable({
    users,
    userGroups,
    session,
    query = "",
}: {
    users: TeamMember[];
    userGroups: TeamGroup[];
    /** The signed-in person, who is never offered changes to their own access. */
    session: { email: string };
    /** The search above the table. */
    query?: string;
}) {
    const openDialog = useConfirmDialog((state) => state.openConfirmDialog);
    const { formatDate } = useDateFormat();
    const remove = useApiMutation(appContracts.removeMember, { problems: "caller" });
    const save = useApiMutation(appContracts.saveMember, { problems: "caller" });
    const shown = matchingMembers(users, query);
    const paged = usePagedItems(shown);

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
    const changeAccess = (user: TeamMember, access: string) =>
        Toast.fromMutation(
            () => save.mutateAsync({ body: { id: user.id, email: user.email, access } }),
            "Access changed",
            "Changing access…",
        );

    return (
        <div className="table-wrap">
            <table className="data-table st-members">
                <thead>
                    <tr>
                        <th>Member</th>
                        <th>
                            <span className="inline-flex items-center gap-1.5">
                                Access
                                <HelpHint label="About access">
                                    Admin can do everything, including Compute, Domains, Integrations and the Team.
                                    Member reads and deploys every Project. A group has its own permissions.
                                </HelpHint>
                            </span>
                        </th>
                        <th>Joined</th>
                        <th>
                            <span className="sr-only">Actions</span>
                        </th>
                    </tr>
                </thead>
                <tbody>
                    {paged.items.map((user) => {
                        const self = user.email === session.email;
                        const name = displayName(user);
                        return (
                            <tr key={user.id} className="row">
                                <td>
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
                                <td>
                                    {user.organizationRole === "owner" || self ? (
                                        <FixedAccess member={user} self={self} />
                                    ) : (
                                        <AccessPicker
                                            member={user}
                                            groups={userGroups}
                                            onChange={(access) => void changeAccess(user, access)}
                                        />
                                    )}
                                </td>
                                <td className="whitespace-nowrap text-ink-3">{formatDate(user.createdAt)}</td>
                                <td className="st-actions-cell">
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
                            <td colSpan={4}>
                                <div className="empty st-team-none">
                                    <SearchIcon aria-hidden className="size-[18px] text-ink-4" />
                                    <p>No member's name or email holds “{query.trim()}”.</p>
                                </div>
                            </td>
                        </tr>
                    )}
                </tbody>
            </table>
            {paged.pager}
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
