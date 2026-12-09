import { appContracts } from "@/shared/contracts/app";
import BreadcrumbSetter from "@/web/components/breadcrumbs-setter";
import { PageShell } from "@/web/components/custom/page-header";
import { useApiQuery } from "@/web/lib/api/use-api";
import { OverviewBoard } from "../operator-boards";
import { OperatorQuery } from "../operator-query";

export default function OperatorOverviewPage() {
    const overview = useApiQuery(appContracts.getOperatorOverview);
    return (
        <PageShell>
            <BreadcrumbSetter items={[{ name: "Platform console", url: "/operator" }, { name: "Overview" }]} />
            <OperatorQuery query={overview}>{(data) => <OverviewBoard overview={data} />}</OperatorQuery>
        </PageShell>
    );
}
