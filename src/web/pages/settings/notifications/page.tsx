import { appContracts } from "@/shared/contracts/app";
import BreadcrumbSetter from "@/web/components/breadcrumbs-setter";
import { ErrorBlock } from "@/web/components/custom/error-block";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { useApiQuery } from "@/web/lib/api/use-api";
import { NoAccess } from "@/web/lib/permissions/can";
import { usePermissions } from "@/web/lib/permissions/use-permissions";
import { SectionsLoading } from "../settings-loading";
import { SetHead } from "../settings-parts";
import AlertEmailSettings from "./alert-email-settings";
import NotificationWebhooks from "./notification-webhooks";
import UsageAlertSettings from "./usage-alert-settings";

export default function NotificationsPage() {
    return (
        <>
            <BreadcrumbSetter items={[{ name: "Settings", url: "/settings" }, { name: "Notifications" }]} />
            <SetHead title="Notifications" />
            <NotificationSections />
        </>
    );
}

/** Alert emails, usage Alerts and Webhooks for those who manage the Organization; No access for anyone else. */
function NotificationSections() {
    const { me, permissions } = usePermissions();
    const allowed = permissions?.can.manageOrganization === true;
    const { data, error, refetch } = useApiQuery(appContracts.getNotifications, {}, { enabled: allowed });
    if (permissions && !allowed) return <NoAccess />;
    if (error && !data) return <ErrorBlock presentation={presentFailure(error)} onRetry={refetch} />;
    if (!data) return <SectionsLoading sections={3} />;
    return (
        <>
            <AlertEmailSettings
                settings={data.alertEmails}
                emailAvailable={data.emailAvailable}
                email={me?.user.email}
            />
            <UsageAlertSettings rules={data.usageAlerts} />
            <NotificationWebhooks webhooks={data.webhooks} environments={data.environments} />
        </>
    );
}
