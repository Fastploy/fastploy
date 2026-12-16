import { keys } from "@/shared/api/keys";
import { appContracts } from "@/shared/contracts/app";
import BreadcrumbSetter from "@/web/components/breadcrumbs-setter";
import { Loader } from "@/web/components/ui/loader";
import { Skeleton } from "@/web/components/ui/skeleton";
import { useApiQuery } from "@/web/lib/api/use-api";
import { useDeployChanges } from "@/web/lib/hooks/use-deploy-changes";
import { failureLine } from "./deployment-history.utils";
import DeploymentsView from "./deployments-view";

/** A Deployment that starts or ends moves the list and the line under the title. */
const DEPLOY_STALE = [keys.prefix(appContracts.listDeployments)];
const CRUMBS = [{ name: "Deployments", url: "/deployments" }];

/** The line under the title: what deploys now, and what failed in the last day; a skeleton holds its place. */
function Summary() {
    const { data, isPending } = useApiQuery(appContracts.getDeploymentsSummary);
    if (isPending) return <Skeleton className="mt-2 h-4 w-72 max-w-full" />;
    // A summary that could not load keeps its line, so the page below it does not move.
    if (!data) return <p className="sub">The summary could not load</p>;
    return (
        <p className="sub">
            {data.active > 0 && (
                <>
                    <span className="flex items-center gap-1">
                        <Loader />
                        {data.active} deploying
                    </span>
                    <span className="sep-dot" />
                </>
            )}
            <span>{failureLine(data)}</span>
        </p>
    );
}

/**
 * The one home for "what shipped": every Deployment of the Organization, with Builds as a second view of the same
 * subject. Each App's live status is Monitoring's.
 */
export default function DeploymentsPage() {
    useDeployChanges(DEPLOY_STALE);
    return (
        <div className="deployments">
            <BreadcrumbSetter items={CRUMBS} />
            <div className="page-head">
                <div className="min-w-0">
                    <h1>Deployments</h1>
                    <Summary />
                </div>
            </div>
            <DeploymentsView />
        </div>
    );
}
