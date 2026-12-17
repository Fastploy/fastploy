import { notificationContracts } from "@/shared/contracts/app/notifications";
import { type UsageAlertKind, usageAlertRules } from "@/shared/model/usage-alert.model";
import { useApiQuery } from "@/web/lib/api/use-api";
import { usePermissions } from "@/web/lib/permissions/use-permissions";

/** A Usage Alert level per measure, where the Organization turned that Alert on. */
type UsageThresholds = Partial<Record<"cpu" | "memory" | "disk", number>>;

/** The usage Alert levels the Organization set, which only an admin may read; others get none. */
export function useUsageThresholds(): UsageThresholds {
    const { permissions } = usePermissions();
    const admin = permissions?.can.manageOrganization === true;
    const { data } = useApiQuery(notificationContracts.getNotifications, {}, { enabled: admin });
    if (!admin || !data) return {};
    const rules = usageAlertRules(data.usageAlerts);
    const level = (kind: UsageAlertKind) => rules.find((rule) => rule.kind === kind && rule.enabled)?.threshold;
    return { cpu: level("SERVER_CPU_HIGH"), memory: level("SERVER_MEMORY_HIGH"), disk: level("SERVER_DISK_HIGH") };
}
