import { appContracts } from "@/shared/contracts/app";
import BreadcrumbSetter from "@/web/components/breadcrumbs-setter";
import { PageShell } from "@/web/components/custom/page-header";
import { useApiQuery } from "@/web/lib/api/use-api";
import { OperatorQuery } from "../../../operator-query";
import { useOperatorAccess } from "../../../use-operator-access";
import { UserDetail } from "./user-detail";

export default function OperatorUserDetailPage({ userId }: { userId: string }) {
    const access = useOperatorAccess();
    const user = useApiQuery(appContracts.getOperatorUser, { params: { userId } });
    return (
        <PageShell>
            <OperatorQuery query={user}>
                {(data) => (
                    <>
                        <BreadcrumbSetter
                            items={[
                                { name: "Platform console", url: "/operator" },
                                { name: "Users", url: "/operator/users" },
                                { name: data.deletedAt ? "Deleted account" : data.name || data.email },
                            ]}
                        />
                        <UserDetail
                            user={data}
                            canManage={access.canManage}
                            isOwner={access.isOwner}
                            isSelf={access.userId === data.id}
                        />
                    </>
                )}
            </OperatorQuery>
        </PageShell>
    );
}
