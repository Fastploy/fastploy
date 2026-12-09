import { appContracts } from "@/shared/contracts/app";
import BreadcrumbSetter from "@/web/components/breadcrumbs-setter";
import PageHeader, { PageShell } from "@/web/components/custom/page-header";
import { useApiQuery } from "@/web/lib/api/use-api";
import { OperatorQuery } from "../../operator-query";
import { OrganizationsTable } from "../../operator-tables";
import { useOperatorAccess } from "../../use-operator-access";

export default function OperatorOrganizationsPage() {
    const { canManage } = useOperatorAccess();
    const organizations = useApiQuery(appContracts.listOperatorOrganizations);
    return (
        <PageShell>
            <BreadcrumbSetter items={[{ name: "Platform console", url: "/operator" }, { name: "Organizations" }]} />
            <PageHeader title="Organizations" />
            <OperatorQuery query={organizations}>
                {(data) => <OrganizationsTable canManage={canManage} data={data} />}
            </OperatorQuery>
        </PageShell>
    );
}
