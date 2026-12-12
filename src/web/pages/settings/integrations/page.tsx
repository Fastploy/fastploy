import { appContracts } from "@/shared/contracts/app";
import BreadcrumbSetter from "@/web/components/breadcrumbs-setter";
import { ErrorBlock } from "@/web/components/custom/error-block";
import PageHeader, { PageShell } from "@/web/components/custom/page-header";
import { Skeleton } from "@/web/components/ui/skeleton";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { useApiQuery } from "@/web/lib/api/use-api";
import { NoAccess } from "@/web/lib/permissions/can";
import { usePermissions } from "@/web/lib/permissions/use-permissions";
import IntegrationsContent from "./integrations-content";

export default function IntegrationsPage() {
    return (
        <PageShell>
            <PageHeader title="Integrations" />
            <BreadcrumbSetter items={[{ name: "Settings", url: "/settings" }, { name: "Integrations" }]} />
            <Integrations />
        </PageShell>
    );
}

/**
 * The Integrations of the Organization for those who manage them; No access for anyone else. Cloudflare and Zeeli
 * Vault are read on their own, since each asks out, and show once they answer.
 */
function Integrations() {
    const { me, permissions } = usePermissions();
    const enabled = permissions?.can.manageIntegrations === true;
    const { data, error } = useApiQuery(appContracts.getIntegrations, {}, { enabled });
    const { data: cloudflare } = useApiQuery(appContracts.getCloudflare, {}, { enabled });
    const { data: zeeliVault } = useApiQuery(appContracts.getZeeliVault, {}, { enabled });
    if (permissions && !enabled) return <NoAccess />;
    if (error && !data) return <ErrorBlock presentation={presentFailure(error)} />;
    if (!data) return <Skeleton className="h-60 w-full" />;
    // Keyed by the Organization, so switching to another starts its dialogs and menus afresh.
    return <IntegrationsContent key={me?.organization?.id} {...data} cloudflare={cloudflare} zeeliVault={zeeliVault} />;
}
