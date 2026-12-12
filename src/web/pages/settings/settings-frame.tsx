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
        // One column on phones that never outgrows the screen; the section links scroll sideways instead.
        <div className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-x-12 gap-y-6 lg:grid-cols-[196px_minmax(0,1fr)]">
            <SettingsNavigation isAdmin={isAdmin} />
            <div className="min-w-0">{children}</div>
        </div>
    );
}
