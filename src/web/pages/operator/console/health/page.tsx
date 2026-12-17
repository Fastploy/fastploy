import { appContracts } from "@/shared/contracts/app";
import BreadcrumbSetter from "@/web/components/breadcrumbs-setter";
import { useApiQuery } from "@/web/lib/api/use-api";
import { HealthBoard } from "../../operator-boards";
import { OperatorQuery } from "../../operator-query";

export default function OperatorHealthPage() {
    const health = useApiQuery(appContracts.getOperatorHealth);
    return (
        <>
            <BreadcrumbSetter items={[{ name: "Platform console", url: "/operator" }, { name: "Platform health" }]} />
            <OperatorQuery query={health} answer>
                {(data) => <HealthBoard health={data} />}
            </OperatorQuery>
        </>
    );
}
