import { Outlet } from "@tanstack/react-router";
import { canManagePlatform, isPlatformRole } from "@/shared/utils/platform-role.utils";
import { Button } from "@/web/components/ui/button";
import { Link } from "@/web/components/ui/link";
import { Skeleton } from "@/web/components/ui/skeleton";
import { NoAccess } from "@/web/lib/permissions/can";
import { ConsoleNotice } from "../operator-ui";
import { useOperatorAccess } from "../use-operator-access";

/** The console's frame: No access for anyone without a platform role, and why it is read-only when it is. */
export default function OperatorLayout() {
    const { me, level } = useOperatorAccess();
    if (!me) return <Skeleton className="h-64 w-full" />;
    if (!level) return <NoAccess />;
    const roleManages = isPlatformRole(me.platformRole) && canManagePlatform(me.platformRole);
    return (
        <div className="flex min-w-0 flex-col gap-6">
            {!roleManages ? (
                <ConsoleNotice>Read-only: your platform role can't make changes.</ConsoleNotice>
            ) : (
                !me.user.twoFactorEnabled && (
                    <ConsoleNotice
                        action={
                            <Button variant="outline" size="sm" asChild>
                                <Link href="/settings/account">Turn on 2FA</Link>
                            </Button>
                        }
                    >
                        Read-only: changes need two-factor authentication.
                    </ConsoleNotice>
                )
            )}
            <Outlet />
        </div>
    );
}
