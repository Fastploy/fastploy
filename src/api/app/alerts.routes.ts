import { bind } from "@/api/bind";
import alertService from "@/server/alerts/alert.service";
import { alertsContracts as contracts } from "@/shared/contracts/app/alerts";

export const alertsRoutes = [
    bind(contracts.listAlerts, ({ identity: { session } }) => alertService.getVisible(session)),
    bind(contracts.setAlertsRead, async ({ identity: { session }, body }) => {
        await alertService.setRead(session, body.alertIds, body.read);
        return { count: await alertService.countUnread(session) };
    }),
];
