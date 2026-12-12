import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { keys } from "@/shared/api/keys";
import { type AlertRow, alertsContracts } from "@/shared/contracts/app/alerts";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { useApiMutation, useApiQuery } from "@/web/lib/api/use-api";

const ALERTS_KEY = keys.of(alertsContracts.listAlerts);

/**
 * Live `alert` changes reach owners, admins and an open App's room; a member's Alert of an App they are not looking at
 * shows within this.
 */
const ALERTS_REFRESH_MS = 60_000;

/**
 * The Alerts the signed-in person sees, as the Alerts page lists them. The sidebar's count and the Overview's Needs
 * attention read this same list, so all three agree; a live `alert` change reads it again.
 */
export function useAlerts(enabled = true) {
    return useApiQuery(alertsContracts.listAlerts, {}, { enabled, refetchInterval: ALERTS_REFRESH_MS });
}

/** The sidebar's count: the open Alerts not read yet, from the list Needs attention and the Alerts page read. */
export function useUnreadAlertCount(enabled: boolean) {
    const { data } = useAlerts(enabled);
    return enabled ? openAlerts(data ?? []).unread.length : 0;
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

    /** Sets each Alert's mark and returns what the changed ones were before, so a refusal puts back only those. */
    const apply = (marks: ReadonlyMap<string, boolean>) => {
        const before = new Map<string, boolean>();
        queryClient.setQueryData<AlertRow[]>(ALERTS_KEY, (rows) =>
            rows?.map((row) => {
                const read = marks.get(row.id);
                if (read === undefined || read === row.read) return row;
                before.set(row.id, row.read);
                return { ...row, read };
            }),
        );
        return before;
    };

    // A read under way would land with the marks from before; once saved, the change reads the list again.
    const save = async (ids: string[], read: boolean, announce: boolean) => {
        await queryClient.cancelQueries({ queryKey: ALERTS_KEY });
        const before = apply(new Map(ids.map((id) => [id, read])));
        await mutation.mutateAsync({ body: { alertIds: ids, read } }).then(
            () => {
                if (!announce) return;
                toast.success(ids.length === 1 ? "Alert marked as read" : `${ids.length} Alerts marked as read`, {
                    action: { label: "Undo", onClick: () => mark(ids, !read) },
                });
            },
            (error: unknown) => {
                apply(before);
                toast.error(presentFailure(error).summary);
            },
        );
    };
    const mark = (ids: string[], read: boolean, announce = false) => void save(ids, read, announce);

    return { mark };
}
