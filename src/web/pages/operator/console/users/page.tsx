import { appContracts } from "@/shared/contracts/app";
import BreadcrumbSetter from "@/web/components/breadcrumbs-setter";
import PageHeader, { PageShell } from "@/web/components/custom/page-header";
import { useApiQuery } from "@/web/lib/api/use-api";
import { OperatorQuery } from "../../operator-query";
import { UsersTable } from "../../operator-tables";
import { useOperatorAccess } from "../../use-operator-access";

export default function OperatorUsersPage() {
    const { canManage, userId } = useOperatorAccess();
    const users = useApiQuery(appContracts.listOperatorUsers);
    return (
        <PageShell>
            <BreadcrumbSetter items={[{ name: "Platform console", url: "/operator" }, { name: "Users" }]} />
            <PageHeader title="Users" />
            <OperatorQuery query={users}>
                {(data) => <UsersTable canManage={canManage} currentUserId={userId} data={data} />}
            </OperatorQuery>
        </PageShell>
    );
}
