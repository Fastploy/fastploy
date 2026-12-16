import type { ReactNode } from "react";
import { usePermissions } from "@/web/lib/permissions/use-permissions";
import SettingsNavigation from "./settings-navigation";

/**
 * Settings' frame: the Organization group of the navigation only for those who manage the Organization, from `/me`.
 * Each page still refuses what its person may not see.
 */
export function SettingsFrame({ children }: { children: ReactNode }) {
    const { permissions } = usePermissions();
    const isAdmin = permissions?.can.manageOrganization === true;
    return (
        // One column under 1024px that never outgrows the screen; the section links scroll sideways instead.
        <div className="settings settings-layout">
            <SettingsNavigation isAdmin={isAdmin} />
            <div className="min-w-0">{children}</div>
        </div>
    );
}
