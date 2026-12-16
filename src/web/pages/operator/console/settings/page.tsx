import { appContracts } from "@/shared/contracts/app";
import BreadcrumbSetter from "@/web/components/breadcrumbs-setter";
import { useApiQuery } from "@/web/lib/api/use-api";
import { ConsoleHead } from "../../console-ui";
import { OperatorQuery } from "../../operator-query";
import { useOperatorAccess } from "../../use-operator-access";
import RestApiSettings from "./rest-api-settings";

/** The platform's own settings, as a reading column: each one's name and what it does, the control at its end. */
export default function PlatformSettingsPage() {
    const { canManage } = useOperatorAccess();
    const settings = useApiQuery(appContracts.getOperatorSettings);
    return (
        <div className="op-read">
            <BreadcrumbSetter items={[{ name: "Platform console", url: "/operator" }, { name: "Platform settings" }]} />
            <ConsoleHead title="Platform settings" />
            <OperatorQuery query={settings}>
                {(data) => (
                    <fieldset disabled={!canManage} className="min-w-0">
                        <RestApiSettings openApiEnabled={data.openApiEnabled} />
                    </fieldset>
                )}
            </OperatorQuery>
        </div>
    );
}
