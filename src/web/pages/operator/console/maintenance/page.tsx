import { appContracts } from "@/shared/contracts/app";
import { updatesRunning } from "@/shared/model/maintenance.model";
import BreadcrumbSetter from "@/web/components/breadcrumbs-setter";
import PageHeader, { PageShell } from "@/web/components/custom/page-header";
import { useApiQuery } from "@/web/lib/api/use-api";
import { OperatorQuery } from "../../operator-query";
import { useOperatorAccess } from "../../use-operator-access";
import PlatformMaintenance from "../settings/platform-maintenance";
import FastployOsUpdates from "./fastploy-os-updates";

/** While a Fastploy OS update runs, the page is read this often so each Server's step appears. */
const REFRESH_MS = 10_000;

/** Fastploy OS updates of the fleet, and the cleanup tasks an operator runs against it. */
export default function OperatorMaintenancePage() {
    const { canManage } = useOperatorAccess();
    const maintenance = useApiQuery(
        appContracts.getOperatorMaintenance,
        {},
        { refetchInterval: ({ state }) => (state.data && updatesRunning(state.data.updates) ? REFRESH_MS : false) },
    );
    return (
        <PageShell>
            <BreadcrumbSetter items={[{ name: "Platform console", url: "/operator" }, { name: "Maintenance" }]} />
            <PageHeader title="Maintenance" />
            <OperatorQuery query={maintenance}>
                {({ updates, organizations }) => (
                    <>
                        <FastployOsUpdates view={updates} />
                        <fieldset disabled={!canManage} className="min-w-0">
                            <PlatformMaintenance organizations={organizations} />
                        </fieldset>
                    </>
                )}
            </OperatorQuery>
        </PageShell>
    );
}
