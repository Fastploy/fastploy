import { appContracts } from "@/shared/contracts/app";
import BreadcrumbSetter from "@/web/components/breadcrumbs-setter";
import { useApiQuery } from "@/web/lib/api/use-api";
import { ConsoleHead } from "../../console-ui";
import { OperatorQuery } from "../../operator-query";
import { AuditTable } from "../../operator-tables";

/** Audit log: every change staff made or tried, with who, the outcome, the target and the reason they gave. */
export default function OperatorAuditPage() {
    const events = useApiQuery(appContracts.listOperatorAudit);
    return (
        <>
            <BreadcrumbSetter items={[{ name: "Platform console", url: "/operator" }, { name: "Audit log" }]} />
            <ConsoleHead title="Audit log" sub="The newest 500 events" />
            <OperatorQuery query={events}>{(data) => <AuditTable data={data} />}</OperatorQuery>
        </>
    );
}
