import type { TeamMember } from "@/shared/contracts/app/team";
import { accessLabel, currentAccess } from "./access.utils";

/** A sort the reader chose on the members: by who they are, their access, or when they joined. */
export type MemberSort = { key: "member" | "access" | "joined"; dir: 1 | -1 } | null;

/** One click sorts ascending, the next descending, the third back to the Team's own order. */
export const nextMemberSort = (current: MemberSort, key: NonNullable<MemberSort>["key"]): MemberSort =>
    current?.key !== key ? { key, dir: 1 } : current.dir === 1 ? { key, dir: -1 } : null;

/** "1 member", "3 members". */
export const membersLabel = (count: number) => `${count} ${count === 1 ? "member" : "members"}`;

const who = (member: TeamMember) =>
    (member.name && member.name !== member.email ? member.name : member.email).toLowerCase();

const SORT_VALUE: Record<NonNullable<MemberSort>["key"], (member: TeamMember) => string | number> = {
    member: who,
    access: (member) => accessLabel(member).toLowerCase(),
    joined: (member) => new Date(member.createdAt).getTime(),
};

/** The members a search and an access filter leave, in the chosen order. */
export function shownMembers(
    members: TeamMember[],
    { query, access, sort }: { query: string; access: string; sort: MemberSort },
): TeamMember[] {
    const words = query.trim().toLowerCase();
    const list = members.filter(
        (member) =>
            (!words || `${member.name} ${member.email}`.toLowerCase().includes(words)) &&
            (!access || accessOf(member) === access),
    );
    if (!sort) return list;
    const value = SORT_VALUE[sort.key];
    return [...list].sort((a, b) => {
        const [x, y] = [value(a), value(b)];
        return (x < y ? -1 : x > y ? 1 : 0) * sort.dir;
    });
}

/** The access filter's value for a member: "owner" for the Owner, else the access their picker shows. */
export const accessOf = (member: TeamMember) => (member.organizationRole === "owner" ? "owner" : currentAccess(member));
