import { appContracts } from "@/shared/contracts/app";
import BreadcrumbSetter from "@/web/components/breadcrumbs-setter";
import PageHeader, { PageShell } from "@/web/components/custom/page-header";
import { useApiQuery } from "@/web/lib/api/use-api";
import { OperatorQuery } from "../../operator-query";
import { ComputesTable } from "../../operator-tables";

export default function OperatorComputesPage() {
    const computes = useApiQuery(appContracts.listOperatorComputes);
    return (
        <PageShell>
            <BreadcrumbSetter items={[{ name: "Platform console", url: "/operator" }, { name: "Compute" }]} />
            <PageHeader title="Compute" />
            <OperatorQuery query={computes}>{(data) => <ComputesTable data={data} />}</OperatorQuery>
        </PageShell>
    );
}
