import { useState } from "react";
import { toast } from "sonner";
import { alertsContracts } from "@/shared/contracts/app/alerts";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { useApiMutation } from "@/web/lib/api/use-api";

/**
 * The Alerts the signed-in person marked here. Marking shows at once and goes back if the server refuses; its
 * change makes the list, the sidebar's count and the Overview stale. `announce` names the result with an Undo, for
 * where a marked row leaves the page.
 */
export function useAlertReads() {
    const [marked, setMarked] = useState<ReadonlyMap<string, boolean>>(() => new Map());
    const mutation = useApiMutation(alertsContracts.setAlertsRead, { problems: "caller" });

    const apply = (ids: string[], value: boolean) =>
        setMarked((current) => new Map([...current, ...ids.map((id) => [id, value] as const)]));

    /** Whether an Alert is read: as marked here, or as the server said. */
    const isRead = (alert: { id: string; read: boolean }) => marked.get(alert.id) ?? alert.read;

    const mark = (ids: string[], value: boolean, announce = false) => {
        apply(ids, value);
        mutation.mutateAsync({ body: { alertIds: ids, read: value } }).then(
            () => {
                if (!announce) return;
                toast.success(ids.length === 1 ? "Alert marked as read" : `${ids.length} Alerts marked as read`, {
                    action: { label: "Undo", onClick: () => mark(ids, !value) },
                });
            },
            (error: unknown) => {
                apply(ids, !value);
                toast.error(presentFailure(error).summary);
            },
        );
    };

    return { isRead, mark };
}
