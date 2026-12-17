import { IconLockFilled } from "@tabler/icons-react";
import type { ReactNode } from "react";
import { StatePage } from "@/web/components/custom/state-page";
import { Button } from "@/web/components/ui/button";
import { Link } from "@/web/components/ui/link";
import { type Permissions, usePermissions } from "./use-permissions";

const CRUMBS = [{ name: "No access" }];

type Capability = Exclude<keyof Permissions["can"], "operator">;

/** The page in place of one the person may not open: the server would refuse what it shows. */
export function NoAccess() {
    const { me } = usePermissions();
    const organization = me?.organization?.name;
    return (
        <StatePage
            icon={IconLockFilled}
            title="No access"
            crumbs={CRUMBS}
            actions={
                <>
                    <Button asChild>
                        <Link href="/">Back to Overview</Link>
                    </Button>
                    <Button variant="outline" asChild>
                        <Link href="/settings/account">Account and security</Link>
                    </Button>
                </>
            }
        >
            {organization ? (
                <>
                    You don't have permission to view this page in <strong>{organization}</strong>. Ask an Organization
                    admin for access.
                </>
            ) : (
                "You don't have permission to view this page. Ask an Organization admin for access."
            )}
        </StatePage>
    );
}

/**
 * Shows `children` only to someone who may do `permission` (a capability of `/me`, or a check of the permissions),
 * and `fallback` otherwise; nothing while `/me` loads, so no control flashes for someone who may not use it.
 */
export function Can({
    permission,
    children,
    fallback = null,
}: {
    permission: Capability | ((permissions: Permissions) => boolean);
    children: ReactNode;
    fallback?: ReactNode;
}) {
    const { permissions } = usePermissions();
    if (!permissions) return null;
    const allowed = typeof permission === "function" ? permission(permissions) : permissions.can[permission];
    return <>{allowed ? children : fallback}</>;
}
