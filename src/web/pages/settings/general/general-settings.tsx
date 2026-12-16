import { NoAccess } from "@/web/lib/permissions/can";
import { usePermissions } from "@/web/lib/permissions/use-permissions";
import { SectionsLoading } from "../settings-loading";
import OrganizationNameCard from "./organization-name-card";

/** General settings, from `/me`: the Organization's name for those who manage it, No access for anyone else. */
export function GeneralSettings() {
    const { me, permissions } = usePermissions();
    if (!me || !permissions) return <SectionsLoading sections={1} />;
    if (!permissions.can.manageOrganization || !me.organization) return <NoAccess />;
    // Keyed by the Organization, so switching to another starts from its name.
    return <OrganizationNameCard key={me.organization.id} name={me.organization.name} />;
}
