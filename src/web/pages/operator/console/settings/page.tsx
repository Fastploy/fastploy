import { appContracts } from "@/shared/contracts/app";
import BreadcrumbSetter from "@/web/components/breadcrumbs-setter";
import PageHeader, { PageShell } from "@/web/components/custom/page-header";
import { useApiQuery } from "@/web/lib/api/use-api";
import { OperatorQuery } from "../../operator-query";
import { useOperatorAccess } from "../../use-operator-access";
import RestApiSettings from "./rest-api-settings";

export default function PlatformSettingsPage() {
    const { canManage } = useOperatorAccess();
    const settings = useApiQuery(appContracts.getOperatorSettings);
    return (
        <PageShell>
            <BreadcrumbSetter items={[{ name: "Platform console", url: "/operator" }, { name: "Platform settings" }]} />
            <PageHeader title="Platform settings" />
            <OperatorQuery query={settings}>
                {(data) => (
                    <fieldset disabled={!canManage} className="min-w-0">
                        <RestApiSettings openApiEnabled={data.openApiEnabled} />
                    </fieldset>
                )}
            </OperatorQuery>
        </PageShell>
    );
}
