import { appContracts } from "@/shared/contracts/app";
import BreadcrumbSetter from "@/web/components/breadcrumbs-setter";
import { useApiQuery } from "@/web/lib/api/use-api";
import { fmt } from "../../console-format";
import { ConsoleHead } from "../../console-ui";
import { OperatorQuery } from "../../operator-query";
import { OrganizationsTable } from "../../operator-tables";
import { useOperatorAccess } from "../../use-operator-access";

/** Organizations: newest first; search by name or slug, filter by status, sort the number columns. */
export default function OperatorOrganizationsPage() {
    const { canManage } = useOperatorAccess();
    const organizations = useApiQuery(appContracts.listOperatorOrganizations);
    const count = organizations.data?.length;
    return (
        <>
            <BreadcrumbSetter items={[{ name: "Platform console", url: "/operator" }, { name: "Organizations" }]} />
            <ConsoleHead title="Organizations" count={count ? fmt(count) : undefined} />
            <OperatorQuery query={organizations}>
                {(data) => <OrganizationsTable canManage={canManage} data={data} />}
            </OperatorQuery>
        </>
    );
}
