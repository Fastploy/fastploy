import { Navigate } from "@tanstack/react-router";
import { usePermissions } from "@/web/lib/permissions/use-permissions";

/** Settings opens on General for those who manage the Organization, on Account and security for anyone else. */
export default function SettingsPage() {
    const { permissions } = usePermissions();
    if (!permissions) return null;
    return <Navigate to={permissions.can.manageOrganization ? "/settings/general" : "/settings/account"} replace />;
}
