import { appContracts } from "@/shared/contracts/app";
import BreadcrumbSetter from "@/web/components/breadcrumbs-setter";
import { PageShell } from "@/web/components/custom/page-header";
import { useApiQuery } from "@/web/lib/api/use-api";
import { OperatorQuery } from "../../../operator-query";
import { useOperatorAccess } from "../../../use-operator-access";
import { OrganizationDetail } from "./organization-detail";

export default function OperatorOrganizationDetailPage({ organizationId }: { organizationId: string }) {
    const { canManage } = useOperatorAccess();
    const organization = useApiQuery(appContracts.getOperatorOrganization, { params: { organizationId } });
    return (
        <PageShell>
            <OperatorQuery query={organization}>
                {(data) => (
                    <>
                        <BreadcrumbSetter
                            items={[
                                { name: "Platform console", url: "/operator" },
                                { name: "Organizations", url: "/operator/organizations" },
                                { name: data.name },
                            ]}
                        />
                        <OrganizationDetail organization={data} canManage={canManage} />
                    </>
                )}
            </OperatorQuery>
        </PageShell>
    );
}
