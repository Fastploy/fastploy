import { IconArrowUpRight as ExternalLink } from "@tabler/icons-react";
import { appPath, type EnvironmentRef } from "@/shared/utils/dashboard-paths.utils";
import { Button } from "@/web/components/ui/button";
import { Link } from "@/web/components/ui/link";

/** A link to an App's page, or to one section of its settings, such as Storage. */
export function AppDetailLink({
    label,
    section,
    ...app
}: EnvironmentRef & { appId: string; label: string; section?: "storage" }) {
    return (
        <Link href={appPath({ ...app, tab: section && "settings", section })}>
            <Button variant="ghost" size="sm" aria-label={label}>
                <ExternalLink />
            </Button>
        </Link>
    );
}
