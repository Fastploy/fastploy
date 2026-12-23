import BreadcrumbSetter from "@/web/components/breadcrumbs-setter";
import { ErrorBlock } from "@/web/components/custom/error-block";
import { Skeleton } from "@/web/components/ui/skeleton";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { useAlerts } from "@/web/lib/hooks/use-alerts";
import { AlertsWorkspace } from "./alerts-workspace";

/**
 * The Alerts the person sees, as a queue and the chosen Alert beside it: Open and Resolved (the last 7 days). A live
 * `alert` change reads them again.
 */
export default function AlertsPage() {
    const alerts = useAlerts();
    return (
        <>
            <BreadcrumbSetter items={[{ name: "Alerts", url: "/alerts" }]} />
            {alerts.data ? (
                <AlertsWorkspace alerts={alerts.data} />
            ) : alerts.error ? (
                <div className="page">
                    <h1 className="sr-only">Alerts</h1>
                    <ErrorBlock presentation={presentFailure(alerts.error)} onRetry={alerts.refetch} />
                </div>
            ) : (
                <AlertsSkeleton />
            )}
        </>
    );
}

const SKELETON_ROWS = ["one", "two", "three", "four", "five", "six"];

/** The queue's head and rows and the Alert's head while the Alerts load, in their places. */
function AlertsSkeleton() {
    return (
        <div className="alerts" role="status" aria-label="Loading Alerts">
            <section className="a-list">
                <div className="a-list-head">
                    <h1>Alerts</h1>
                </div>
                <div className="a-sub">
                    <Skeleton className="h-3 w-24" />
                </div>
                <div className="a-items">
                    {SKELETON_ROWS.map((key) => (
                        <div key={key} className="a-item a-skel">
                            <Skeleton className="size-4 rounded-full" />
                            <Skeleton className="h-3.5 w-3/4" />
                            <Skeleton className="h-3 w-8" />
                            <Skeleton className="a-m h-3 w-1/2" />
                        </div>
                    ))}
                </div>
            </section>
            <section className="a-detail">
                <div className="a-detail-in">
                    <Skeleton className="h-6 w-2/3" />
                    <Skeleton className="mt-3 h-5 w-40" />
                    <Skeleton className="a-skel-what mt-7 h-4" />
                    <Skeleton className="mt-2 h-4 w-1/2" />
                </div>
            </section>
        </div>
    );
}
