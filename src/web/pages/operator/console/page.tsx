import { appContracts } from "@/shared/contracts/app";
import BreadcrumbSetter from "@/web/components/breadcrumbs-setter";
import { useApiQuery } from "@/web/lib/api/use-api";
import { OverviewBoard } from "../operator-boards";
import { OperatorQuery } from "../operator-query";

export default function OperatorOverviewPage() {
    const overview = useApiQuery(appContracts.getOperatorOverview);
    // The Compute that are not connected, by name; the Overview's counts don't wait for them.
    const computes = useApiQuery(appContracts.listOperatorComputes);
    return (
        <>
            <BreadcrumbSetter items={[{ name: "Platform console", url: "/operator" }, { name: "Overview" }]} />
            <OperatorQuery query={overview} answer>
                {(data) => <OverviewBoard overview={data} computes={computes.data} />}
            </OperatorQuery>
        </>
    );
}
