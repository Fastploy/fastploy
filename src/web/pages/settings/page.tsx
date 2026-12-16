import { usePermissions } from "@/web/lib/permissions/use-permissions";
import { ProjectRedirect } from "../project/project-redirect";

/** Settings opens on General for those who manage the Organization, on Account and security for anyone else. */
export default function SettingsPage() {
    const { permissions } = usePermissions();
    if (!permissions) return null;
    return <ProjectRedirect href={permissions.can.manageOrganization ? "/settings/general" : "/settings/account"} />;
}
