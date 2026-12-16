import { appContracts } from "@/shared/contracts/app";
import BreadcrumbSetter from "@/web/components/breadcrumbs-setter";
import { useApiQuery } from "@/web/lib/api/use-api";
import { OperatorQuery } from "../../../operator-query";
import { useOperatorAccess } from "../../../use-operator-access";
import { UserDetail } from "./user-detail";

export default function OperatorUserDetailPage({ userId }: { userId: string }) {
    const access = useOperatorAccess();
    const user = useApiQuery(appContracts.getOperatorUser, { params: { userId } });
    return (
        <>
            <OperatorQuery answer query={user}>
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
        </>
    );
}
