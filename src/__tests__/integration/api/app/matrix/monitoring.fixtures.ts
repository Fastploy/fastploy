import type { alertsContracts } from "@/shared/contracts/app/alerts";
import type { monitoringContracts } from "@/shared/contracts/app/monitoring";
import type { Fixture } from "./matrix.utils";

/** Everyone signed in reads usage, filtered to what they may read. */
export function monitoringFixtures() {
    return {
        listMonitoringComputes: {},
        getServerUsage: {},
        getAppUsage: {},
        getVolumeUsage: {},
        getServerSeries: { query: { range: "1h" } },
        getLiveServerUsage: {},
    } satisfies Record<keyof typeof monitoringContracts, Fixture>;
}

/** Each person sees and marks only the Alerts of what they may read. */
export function alertsFixtures() {
    return {
        listAlerts: {},
        setAlertsRead: { body: { alertIds: ["no-such-alert"], read: true } },
    } satisfies Record<keyof typeof alertsContracts, Fixture>;
}
