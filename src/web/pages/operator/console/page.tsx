import { appContracts } from "@/shared/contracts/app";
import BreadcrumbSetter from "@/web/components/breadcrumbs-setter";
import { useApiQuery } from "@/web/lib/api/use-api";
import { OverviewBoard } from "../operator-boards";
import { ConsoleLoading, OperatorQuery } from "../operator-query";

export default function OperatorOverviewPage() {
    const overview = useApiQuery(appContracts.getOperatorOverview);
    // The Compute that are not connected, by name. The page waits for them, so their section never pushes the
    // activity down; when they can't be read, the Overview shows without it.
    const computes = useApiQuery(appContracts.listOperatorComputes);
    return (
        <>
            <BreadcrumbSetter items={[{ name: "Platform console", url: "/operator" }, { name: "Overview" }]} />
            <OperatorQuery query={overview} answer>
                {(data) =>
                    computes.isPending ? (
                        <ConsoleLoading answer />
                    ) : (
                        <OverviewBoard overview={data} computes={computes.data} />
                    )
                }
            </OperatorQuery>
        </>
    );
}
