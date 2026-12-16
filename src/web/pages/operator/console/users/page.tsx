import { appContracts } from "@/shared/contracts/app";
import BreadcrumbSetter from "@/web/components/breadcrumbs-setter";
import { useApiQuery } from "@/web/lib/api/use-api";
import { fmt } from "../../console-format";
import { ConsoleHead } from "../../console-ui";
import { OperatorQuery } from "../../operator-query";
import { UsersTable } from "../../operator-tables";
import { useOperatorAccess } from "../../use-operator-access";

/** Users: every account, newest first. A row opens the account; its menu suspends or restores it (not your own). */
export default function OperatorUsersPage() {
    const { canManage, userId } = useOperatorAccess();
    const users = useApiQuery(appContracts.listOperatorUsers);
    const count = users.data?.length;
    return (
        <>
            <BreadcrumbSetter items={[{ name: "Platform console", url: "/operator" }, { name: "Users" }]} />
            <ConsoleHead title="Users" count={count ? fmt(count) : undefined} />
            <OperatorQuery query={users}>
                {(data) => <UsersTable canManage={canManage} currentUserId={userId} data={data} />}
            </OperatorQuery>
        </>
    );
}
