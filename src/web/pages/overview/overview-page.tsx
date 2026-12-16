import { keys } from "@/shared/api/keys";
import { appContracts } from "@/shared/contracts/app";
import BreadcrumbSetter from "@/web/components/breadcrumbs-setter";
import { ErrorBlock } from "@/web/components/custom/error-block";
import { Skeleton } from "@/web/components/ui/skeleton";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { useApiQuery } from "@/web/lib/api/use-api";
import { useAlerts } from "@/web/lib/hooks/use-alerts";
import { useDeployChanges } from "@/web/lib/hooks/use-deploy-changes";
import OverviewDashboard from "./overview-dashboard";

const CRUMBS = [{ name: "Overview", url: "/" }];
/** A Deployment that starts or ends moves Recent Deployments and the line under the title. */
const DEPLOY_STALE = [keys.prefix(appContracts.getOverview)];
/** Compute and App usage are samples, not events: read again as Monitoring reads them, less often. */
const USAGE_REFRESH_MS = 30_000;

/**
 * The Overview, read in one call: what the person may read in the active Organization. It shows once the Alerts
 * have answered too, so Needs attention never pushes the Projects down after the page appears.
 */
export default function OverviewPage() {
    const overview = useApiQuery(appContracts.getOverview, {}, { refetchInterval: USAGE_REFRESH_MS });
    const alerts = useAlerts();
    useDeployChanges(DEPLOY_STALE);
    const alertsSettled = alerts.data !== undefined || alerts.error !== null;
    return (
        // The Overview's parts lay out on its own width (design-pages.css), which the sidebar's width changes.
        <div className="overview">
            <BreadcrumbSetter items={CRUMBS} />
            {overview.data && alertsSettled ? (
                <OverviewDashboard data={overview.data.data} />
            ) : overview.error ? (
                <ErrorBlock presentation={presentFailure(overview.error)} />
            ) : (
                <OverviewSkeleton />
            )}
        </div>
    );
}

const SKELETON_ROWS = ["first", "second", "third"];
const SKELETON_CELLS = ["a", "b", "c", "d"];

/** The Overview's own shape while it loads: its title and line, and the Projects board's rows of cells. */
function OverviewSkeleton() {
    return (
        <div role="status" aria-label="Loading page">
            <div className="page-head">
                <div className="min-w-0 flex-1">
                    <Skeleton className="h-7 w-72 max-w-full" />
                    <Skeleton className="mt-2 h-4 w-96 max-w-full" />
                </div>
            </div>
            <div className="section">
                <div className="section-head">
                    <Skeleton className="h-4 w-20" />
                </div>
                <div className="list-group board">
                    {SKELETON_ROWS.map((row) => (
                        <div key={row} className="board-row">
                            <div className="flex items-center gap-3">
                                <span className="mark" />
                                <div className="stack-2">
                                    <Skeleton className="h-3.5 w-28" />
                                    <Skeleton className="h-3 w-24" />
                                </div>
                            </div>
                            <div className="envs">
                                <div className="env">
                                    <Skeleton className="h-3 w-16" />
                                    <div className="cells">
                                        {SKELETON_CELLS.map((cell) => (
                                            <span key={cell} className="cell checking" />
                                        ))}
                                    </div>
                                </div>
                            </div>
                            <div className="side" />
                        </div>
                    ))}
                </div>
            </div>
        </div>
    );
}
