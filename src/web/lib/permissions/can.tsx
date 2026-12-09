import { IconShieldLock as ShieldLock } from "@tabler/icons-react";
import type { ReactNode } from "react";
import CenteredPage from "@/web/components/custom/centered-page";
import { Button } from "@/web/components/ui/button";
import { Link } from "@/web/components/ui/link";
import { type Permissions, usePermissions } from "./use-permissions";

type Capability = Exclude<keyof Permissions["can"], "operator">;

/** The page in place of one the person may not open: the server would refuse what it shows. */
export function NoAccess() {
    return (
        <CenteredPage icon={ShieldLock} title="No access" description="Ask an admin for access.">
            <Button variant="outline" asChild>
                <Link href="/">Back to Overview</Link>
            </Button>
        </CenteredPage>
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
