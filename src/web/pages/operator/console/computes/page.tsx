import { appContracts } from "@/shared/contracts/app";
import BreadcrumbSetter from "@/web/components/breadcrumbs-setter";
import { useApiQuery } from "@/web/lib/api/use-api";
import { fmt } from "../../console-format";
import { ConsoleHead } from "../../console-ui";
import { OperatorQuery } from "../../operator-query";
import { ComputesTable } from "../../operator-tables";

/** Compute: every Organization's Compute, newest first, to read. Filter by status to find the ones not connected. */
export default function OperatorComputesPage() {
    const computes = useApiQuery(appContracts.listOperatorComputes);
    const count = computes.data?.length;
    return (
        <>
            <BreadcrumbSetter items={[{ name: "Platform console", url: "/operator" }, { name: "Compute" }]} />
            <ConsoleHead title="Compute" count={count ? fmt(count) : undefined} />
            <OperatorQuery query={computes}>{(data) => <ComputesTable data={data} />}</OperatorQuery>
        </>
    );
}
