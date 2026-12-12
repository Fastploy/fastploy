import { IconActivityHeartbeat, IconMail, IconWebhook } from "@tabler/icons-react";
import { appContracts } from "@/shared/contracts/app";
import BreadcrumbSetter from "@/web/components/breadcrumbs-setter";
import { ErrorBlock } from "@/web/components/custom/error-block";
import PageHeader, { PageShell } from "@/web/components/custom/page-header";
import { SettingsSections } from "@/web/components/custom/settings-sections";
import { Skeleton } from "@/web/components/ui/skeleton";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { useApiQuery } from "@/web/lib/api/use-api";
import { NoAccess } from "@/web/lib/permissions/can";
import { usePermissions } from "@/web/lib/permissions/use-permissions";
import AlertEmailSettings from "./alert-email-settings";
import NotificationWebhooks from "./notification-webhooks";
import UsageAlertSettings from "./usage-alert-settings";

export default function NotificationsPage() {
    return (
        <PageShell>
            <PageHeader title="Notifications" />
            <BreadcrumbSetter items={[{ name: "Settings", url: "/settings" }, { name: "Notifications" }]} />
            <NotificationSections />
        </PageShell>
    );
}

/** Alert emails, usage Alerts and Webhooks for those who manage the Organization; No access for anyone else. */
function NotificationSections() {
    const { permissions } = usePermissions();
    const allowed = permissions?.can.manageOrganization === true;
    const { data, error } = useApiQuery(appContracts.getNotifications, {}, { enabled: allowed });
    if (permissions && !allowed) return <NoAccess />;
    if (error && !data) return <ErrorBlock presentation={presentFailure(error)} />;
    if (!data) return <Skeleton className="h-40 w-full max-w-2xl" />;
    return (
        <SettingsSections
            filterable={false}
            sections={[
                {
                    id: "alert-emails",
                    mergeHeading: true,
                    title: "Alert emails",
                    icon: <IconMail />,
                    content: <AlertEmailSettings settings={data.alertEmails} emailAvailable={data.emailAvailable} />,
                },
                {
                    id: "usage-alerts",
                    mergeHeading: true,
                    title: "Usage Alerts",
                    icon: <IconActivityHeartbeat />,
                    content: <UsageAlertSettings rules={data.usageAlerts} />,
                },
                {
                    id: "webhooks",
                    mergeHeading: true,
                    title: "Webhooks",
                    icon: <IconWebhook />,
                    content: <NotificationWebhooks webhooks={data.webhooks} environments={data.environments} />,
                },
            ]}
        />
    );
}
