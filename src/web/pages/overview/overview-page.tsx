import { keys } from "@/shared/api/keys";
import { appContracts } from "@/shared/contracts/app";
import BreadcrumbSetter from "@/web/components/breadcrumbs-setter";
import { ErrorBlock } from "@/web/components/custom/error-block";
import { PageShell, PageSkeleton } from "@/web/components/custom/page-header";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { useApiQuery } from "@/web/lib/api/use-api";
import { useDeployChanges } from "@/web/lib/hooks/use-deploy-changes";
import OverviewDashboard from "./overview-dashboard";

const CRUMBS = [{ name: "Overview", url: "/" }];
/** A Deployment that starts or ends moves Recent Deployments and the line under the title. */
const DEPLOY_STALE = [keys.prefix(appContracts.getOverview)];
/** Compute and App usage are samples, not events: read again as Monitoring reads them, less often. */
const USAGE_REFRESH_MS = 30_000;

/** The Overview, read in one call: what the person may read in the active Organization. */
export default function OverviewPage() {
    const overview = useApiQuery(appContracts.getOverview, {}, { refetchInterval: USAGE_REFRESH_MS });
    useDeployChanges(DEPLOY_STALE);
    return (
        <PageShell>
            <BreadcrumbSetter items={CRUMBS} />
            {overview.data ? (
                <OverviewDashboard data={overview.data.data} computeOptions={overview.data.computeOptions} />
            ) : overview.error ? (
                <ErrorBlock presentation={presentFailure(overview.error)} />
            ) : (
                <PageSkeleton />
            )}
        </PageShell>
    );
}
