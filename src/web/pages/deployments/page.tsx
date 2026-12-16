import { keys } from "@/shared/api/keys";
import { appContracts } from "@/shared/contracts/app";
import BreadcrumbSetter from "@/web/components/breadcrumbs-setter";
import PageHeader, { PageShell } from "@/web/components/custom/page-header";
import { useApiQuery } from "@/web/lib/api/use-api";
import { useDeployChanges } from "@/web/lib/hooks/use-deploy-changes";
import { summaryLine } from "./deployment-history.utils";
import DeploymentsView from "./deployments-view";

/** A Deployment that starts or ends moves the list and the line under the title. */
const DEPLOY_STALE = [keys.prefix(appContracts.listDeployments)];

/** The line under the title; while it loads, a skeleton holds its place so the list below never jumps. */
function description(summary: ReturnType<typeof useApiQuery<typeof appContracts.getDeploymentsSummary>>) {
    if (summary.data) return summaryLine(summary.data);
    if (summary.isPending) return <span aria-hidden className="skel inline-block h-3 w-56 align-middle" />;
    return undefined;
}

/**
 * The one home for "what shipped": every Deployment of the Organization, with Builds as a second view of the same
 * subject. Each App's live status is Monitoring's.
 */
export default function DeploymentsPage() {
    const summary = useApiQuery(appContracts.getDeploymentsSummary);
    useDeployChanges(DEPLOY_STALE);
    return (
        <PageShell>
            <PageHeader title="Deployments" description={description(summary)} />
            <BreadcrumbSetter items={[{ name: "Deployments", url: "/deployments" }]} />
            <DeploymentsView />
        </PageShell>
    );
}
