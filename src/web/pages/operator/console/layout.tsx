import { Outlet } from "@tanstack/react-router";
import { canManagePlatform, isPlatformRole } from "@/shared/utils/platform-role.utils";
import { enumLabel } from "@/shared/utils/enum-label.utils";
import { Link } from "@/web/components/ui/link";
import { NoAccess } from "@/web/lib/permissions/can";
import { TOPBAR_ACTIONS_SLOT_ID } from "@/web/shell/breadcrumbs-generator";
import { SlotPortal } from "@/web/shell/slot-portal";
import { ConsoleHead, RoleChip } from "../console-ui";
import { ConsoleNotice } from "../operator-ui";
import { useOperatorAccess } from "../use-operator-access";

/**
 * The console's frame: No access for anyone without a platform role, the signed-in role in the top bar, and why the
 * console is read-only when it is.
 */
export default function OperatorLayout() {
    const { me, level, canManage } = useOperatorAccess();
    if (!me) return <ConsoleHead loading />;
    if (!level) return <NoAccess />;
    const roleManages = isPlatformRole(me.platformRole) && canManagePlatform(me.platformRole);
    return (
        <>
            {isPlatformRole(me.platformRole) && (
                <SlotPortal id={TOPBAR_ACTIONS_SLOT_ID}>
                    <RoleChip role={enumLabel(me.platformRole)} email={me.user.email} canManage={canManage} />
                </SlotPortal>
            )}
            {!roleManages ? (
                <ConsoleNotice>Read-only: your platform role can't make changes.</ConsoleNotice>
            ) : (
                !me.user.twoFactorEnabled && (
                    <ConsoleNotice
                        action={
                            <Link href="/settings/account" className="btn btn-sm">
                                Turn on 2FA
                            </Link>
                        }
                    >
                        Read-only: changes need two-factor authentication.
                    </ConsoleNotice>
                )
            )}
            <Outlet />
        </>
    );
}
