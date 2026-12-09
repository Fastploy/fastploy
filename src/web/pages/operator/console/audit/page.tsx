import { appContracts } from "@/shared/contracts/app";
import BreadcrumbSetter from "@/web/components/breadcrumbs-setter";
import PageHeader, { PageShell } from "@/web/components/custom/page-header";
import { useApiQuery } from "@/web/lib/api/use-api";
import { OperatorQuery } from "../../operator-query";
import { AuditTable } from "../../operator-tables";

export default function OperatorAuditPage() {
    const events = useApiQuery(appContracts.listOperatorAudit);
    return (
        <PageShell>
            <BreadcrumbSetter items={[{ name: "Platform console", url: "/operator" }, { name: "Audit log" }]} />
            <PageHeader title="Audit log" />
            <OperatorQuery query={events}>{(data) => <AuditTable data={data} />}</OperatorQuery>
        </PageShell>
    );
}
