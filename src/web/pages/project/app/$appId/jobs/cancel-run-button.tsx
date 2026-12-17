import { IconPlayerStopFilled as Stop } from "@tabler/icons-react";
import { appContracts } from "@/shared/contracts/app";
import type { AppJobRun } from "@/shared/model/app-job.model";
import { Button } from "@/web/components/ui/button";
import { useApiMutation } from "@/web/lib/api/use-api";
import { useConfirmDialog } from "@/web/lib/states/zustand.states";
import { Actions } from "@/web/lib/utils/actions.utils";
import { Toast } from "@/web/lib/utils/toast.utils";
import { canCancel } from "./jobs-view.utils";

/** Nothing for a run that ended or is being cancelled, whose status says so. */
export default function CancelRunButton({ appId, run, name }: { appId: string; run: AppJobRun; name: string }) {
    const openConfirmDialog = useConfirmDialog((state) => state.openConfirmDialog);
    const cancel = useApiMutation(appContracts.cancelRun, { problems: "caller" });
    if (!canCancel(run)) return null;
    const ask = async () => {
        const confirmed = await openConfirmDialog({
            title: "Cancel this run?",
            description: "Its command stops. What it already did stays.",
            okButton: "Cancel run",
            cancelButton: "Keep running",
        });
        if (!confirmed) return;
        await Toast.fromMutation(
            () => cancel.mutateAsync({ params: { appId, runId: run.id } }),
            "Cancellation requested",
            "Cancelling…",
        );
    };
    return (
        <Button
            variant="ghost"
            size="sm"
            className="text-danger"
            disabled={cancel.isPending}
            aria-label={`Cancel run of ${name}`}
            onClick={Actions.handler(ask)}
        >
            <Stop /> Cancel
        </Button>
    );
}
