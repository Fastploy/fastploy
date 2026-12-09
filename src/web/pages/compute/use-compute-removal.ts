import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { keys } from "@/shared/api/keys";
import { computeContracts as contracts } from "@/shared/contracts/app/compute";
import type { ComputeDecommissionStateModel } from "@/shared/model/compute-management.model";
import { CatchUtils } from "@/shared/utils/catch.utils";
import { useApiMutation, useApiQuery } from "@/web/lib/api/use-api";
import type { ComputeRemovalDraft } from "./compute-removal-content";

const initialRemoval: ComputeRemovalDraft = { mode: "UNINSTALL", eraseData: false, confirmation: "" };
const initialProgress: ComputeDecommissionStateModel = {
    status: "NONE",
    totalNodes: 0,
    cleanedNodes: 0,
    failedNodes: 0,
    pendingNodes: 0,
    nodes: [],
};
/** While Fastploy uninstalls itself from the Servers, the cleanup's progress is read this often. */
const CLEANUP_REFRESH_MS = 3_000;

/** Server cleanup progress, read every 3 seconds while `following`; `finish` runs once the Compute is gone. */
function useCleanupProgress(computeId: string, following: boolean, finish: (message: string) => void) {
    const cleanup = useApiQuery(
        contracts.getComputeDecommission,
        { params: { computeId } },
        { enabled: following, refetchInterval: CLEANUP_REFRESH_MS },
    );
    const done = following && cleanup.data?.status === "SUCCEEDED";
    useEffect(() => {
        if (done) finish("Compute removed");
    }, [done, finish]);
    return { progress: (following && cleanup.data) || initialProgress, refetchProgress: cleanup.refetch };
}

export function useComputeRemoval(computeId: string, decommissioning: boolean) {
    const navigate = useNavigate();
    const queryClient = useQueryClient();
    const [open, setOpen] = useState(false);
    const [removal, setRemoval] = useState(initialRemoval);
    const [started, setStarted] = useState(decommissioning);
    const [forceConfirmation, setForceConfirmation] = useState("");
    const removalContext = useApiQuery(contracts.getComputeRemoval, { params: { computeId } }, { enabled: open });
    const context = removalContext.data;
    const finish = useCallback(
        (message: string) => {
            toast.success(message);
            setOpen(false);
            // The list drops the Compute; its own reads are not asked again, since it is gone.
            void queryClient.invalidateQueries({ queryKey: keys.of(contracts.listComputes) });
            CatchUtils.detach(navigate({ href: "/compute" }), "open Compute");
        },
        [queryClient, navigate],
    );
    // A Compute already being decommissioned is followed with its dialog closed too, so its page moves on once
    // the Compute is gone.
    const { progress, refetchProgress } = useCleanupProgress(computeId, started && (open || decommissioning), finish);
    const removeCompute = useApiMutation(contracts.removeCompute);
    const retryCleanup = useApiMutation(contracts.retryComputeCleanup, {
        onSuccess: () => {
            toast.success("Cleanup restarted");
            void refetchProgress();
        },
    });
    const send = (body: { confirmation: string; mode: "UNINSTALL" | "FORGET" | "CANCEL_SETUP"; eraseData: boolean }) =>
        removeCompute.mutateAsync({ params: { computeId }, body }).catch(() => undefined);
    const remove = async () => {
        if (!context) return;
        const mode = context.kind === "DRAFT" ? "CANCEL_SETUP" : context.kind === "UNMANAGED" ? "FORGET" : removal.mode;
        const result = await send({
            confirmation: removal.confirmation,
            mode,
            eraseData: mode === "UNINSTALL" && removal.eraseData,
        });
        if (!result) return;
        if (result.deleted) {
            finish(context.kind === "DRAFT" ? "Setup removed" : "Compute forgotten");
            return;
        }
        setStarted(true);
        toast.success("Uninstall started");
    };
    const retry = async () => retryCleanup.mutate({ params: { computeId } });
    const forceForget = async () => {
        const result = await send({ confirmation: forceConfirmation, mode: "FORGET", eraseData: false });
        if (result?.deleted) finish("Compute forgotten");
    };
    const pending = removeCompute.isPending || retryCleanup.isPending;
    const changeOpen = (next: boolean) => {
        if (pending) return;
        setOpen(next);
        if (next) {
            setStarted(decommissioning);
            return;
        }
        setRemoval(initialRemoval);
        setForceConfirmation("");
    };
    return {
        open,
        changeOpen,
        removal,
        setRemoval,
        context,
        contextError: removalContext.error ? "Couldn't check this Compute. Try again." : undefined,
        loadContext: () => removalContext.refetch(),
        started,
        forceConfirmation,
        setForceConfirmation,
        progress,
        pending,
        remove,
        retry,
        forceForget,
    };
}
