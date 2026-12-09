import { IconBuilding } from "@tabler/icons-react";
import { SettingsSections } from "@/web/components/custom/settings-sections";
import { Skeleton } from "@/web/components/ui/skeleton";
import { NoAccess } from "@/web/lib/permissions/can";
import { usePermissions } from "@/web/lib/permissions/use-permissions";
import OrganizationNameCard from "./organization-name-card";

/** General settings, from `/me`: the Organization's name for those who manage it, No access for anyone else. */
export function GeneralSettings() {
    const { me, permissions } = usePermissions();
    if (!me || !permissions) return <Skeleton className="h-40 w-full max-w-2xl" />;
    if (!permissions.can.manageOrganization || !me.organization) return <NoAccess />;
    return (
        <SettingsSections
            filterable={false}
            sections={[
                {
                    id: "name",
                    mergeHeading: true,
                    title: "Name",
                    icon: <IconBuilding />,
                    // Keyed by the Organization, so switching to another starts from its name.
                    content: <OrganizationNameCard key={me.organization.id} name={me.organization.name} />,
                },
            ]}
        />
    );
}
