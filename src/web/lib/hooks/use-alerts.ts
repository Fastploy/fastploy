import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { keys } from "@/shared/api/keys";
import { type AlertRow, alertsContracts } from "@/shared/contracts/app/alerts";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { useApiMutation, useApiQuery } from "@/web/lib/api/use-api";

const ALERTS_KEY = keys.of(alertsContracts.listAlerts);

/**
 * The Alerts the signed-in person sees, as the Alerts page lists them. The sidebar's count and the Overview's Needs
 * attention read this same list, so all three agree; a live `alert` change reads it again.
 */
export function useAlerts(enabled = true) {
    return useApiQuery(alertsContracts.listAlerts, {}, { enabled });
}

/** The open Alerts, those not read first: what the sidebar counts and Needs attention lists. */
export function openAlerts<A extends Pick<AlertRow, "resolvedAt" | "read">>(alerts: readonly A[]) {
    const open = alerts.filter(({ resolvedAt }) => !resolvedAt);
    return { unread: open.filter(({ read }) => !read), read: open.filter(({ read }) => read) };
}

/**
 * Marks Alerts read or unread for the signed-in person. The mark shows at once in the list every surface reads, and
 * goes back if the server refuses. `announce` names the result with an Undo, for where a marked row leaves the page.
 */
export function useAlertReads() {
    const queryClient = useQueryClient();
    const mutation = useApiMutation(alertsContracts.setAlertsRead, { problems: "caller" });

    // The change reads the list again once it is saved, so a read already under way cannot keep the marks from before.
    const apply = (ids: string[], read: boolean) => {
        const marked = new Set(ids);
        queryClient.setQueryData<AlertRow[]>(ALERTS_KEY, (rows) =>
            rows?.map((row) => (marked.has(row.id) ? { ...row, read } : row)),
        );
    };

    const mark = (ids: string[], read: boolean, announce = false) => {
        apply(ids, read);
        mutation.mutateAsync({ body: { alertIds: ids, read } }).then(
            () => {
                if (!announce) return;
                toast.success(ids.length === 1 ? "Alert marked as read" : `${ids.length} Alerts marked as read`, {
                    action: { label: "Undo", onClick: () => mark(ids, !read) },
                });
            },
            (error: unknown) => {
                apply(ids, !read);
                toast.error(presentFailure(error).summary);
            },
        );
    };

    return { mark };
}
