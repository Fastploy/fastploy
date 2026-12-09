import { usePermissions } from "@/web/lib/permissions/use-permissions";

/**
 * What the signed-in operator may do in the console, from `/me`: a manager or owner with two-factor sign-in may
 * change things, an owner may also manage platform access. The server stays the authority.
 */
export function useOperatorAccess() {
    const { me, permissions } = usePermissions();
    const level = permissions?.operator ?? null;
    return {
        me,
        level,
        canManage: level === "manager" || level === "owner",
        isOwner: level === "owner",
        userId: me?.user.id,
    };
}
