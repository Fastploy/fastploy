import {
    IconDotsFilled as MoreHorizontal,
    IconPlayerPlayFilled as Play,
    IconRefresh as Refresh,
    IconRotateClockwise as Restart,
    IconPlayerStopFilled as Square,
    IconTrashFilled as Trash,
    IconCircleXFilled as Unlink,
} from "@tabler/icons-react";
import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { toast } from "sonner";
import { appContracts } from "@/shared/contracts/app";
import type { FileStackWorkspaceModel } from "@/shared/model/file-stack.model";
import { environmentPath } from "@/shared/utils/dashboard-paths.utils";
import { ProductIcon } from "@/web/components/custom/product-icons";
import { Button } from "@/web/components/ui/button";
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuSeparator,
    DropdownMenuTrigger,
} from "@/web/components/ui/dropdown-menu";
import { useApiMutation } from "@/web/lib/api/use-api";
import { useConfirmDialog, useInputDialog } from "@/web/lib/states/zustand.states";
import { Toast } from "@/web/lib/utils/toast.utils";
import { canApply, isStackBusy, orphansToDelete } from "./stack-status";

const appCount = (count: number) => `${count} ${count === 1 ? "App" : "Apps"}`;

type StackActionState = Pick<
    FileStackWorkspaceModel,
    "id" | "name" | "projectId" | "environmentId" | "desiredState" | "lifecycleStatus"
> & {
    plan?: Pick<NonNullable<FileStackWorkspaceModel["plan"]>, "id" | "status" | "services">;
    members: Array<Pick<FileStackWorkspaceModel["members"][number], "id">>;
    deployments: Array<Pick<FileStackWorkspaceModel["deployments"][number], "status">>;
};

/**
 * Lifecycle cluster for a Stack. Mirrors AppActionButtons so the primary
 * action sits in the same place whether you are looking at an App or a Stack.
 */
export default function StackActionButtons({
    stack,
    canWrite,
    canDelete,
}: {
    stack: StackActionState;
    canWrite: boolean;
    canDelete: boolean;
}) {
    const navigate = useNavigate();
    const openConfirmDialog = useConfirmDialog((state) => state.openConfirmDialog);
    const openInputDialog = useInputDialog((state) => state.openInputDialog);
    const [submitting, setSubmitting] = useState(false);
    const running = isStackBusy(stack) || submitting;
    const stopped = stack.desiredState === "STOPPED";

    const mutations = useStackMutations();
    const run = async <T,>(call: () => Promise<T>, message: string, undo?: () => void) => {
        setSubmitting(true);
        try {
            return await Toast.fromMutation(
                call,
                message,
                undefined,
                undo ? { action: () => ({ label: "Undo", onClick: undo }) } : undefined,
            );
        } finally {
            setSubmitting(false);
        }
    };
    const params = { stackId: stack.id };

    // Removed services chosen on the Plan tab go with the plan, after one more confirmation since their data goes too.
    const apply = async (planId: string) => {
        const deleteOrphans = orphansToDelete(planId);
        if (deleteOrphans.length > 0) {
            const confirmed = await openConfirmDialog({
                title: `Delete ${deleteOrphans.join(", ")}?`,
                description: "Deletes their data. This can't be undone.",
                okButton: "Delete and apply",
                destructive: true,
            });
            if (!confirmed) return;
        }
        const result = await run(
            () => mutations.apply.mutateAsync({ params: { planId }, body: { deleteOrphans } }),
            "Plan applied",
        );
        if (result?.waitingForSecrets) toast.info("Applied. Set the missing secrets, then apply again to deploy.");
    };

    const start = () => run(() => mutations.start.mutateAsync({ params }), "Stack started");
    // Stopping keeps domains, configuration and data, so it happens at once with an Undo, like an App.
    const stop = () =>
        run(
            () => mutations.stop.mutateAsync({ params }),
            "Stack stopped",
            () => void start(),
        );

    const restart = async () => {
        const confirmed = await openConfirmDialog({
            title: `Restart ${stack.name}?`,
            description: "Restarts every App in order. Nothing is rebuilt.",
            okButton: "Restart Apps",
        });
        if (!confirmed) return;
        await run(() => mutations.restart.mutateAsync({ params }), "Apps restarted");
    };

    const cancel = async () => {
        const confirmed = await openConfirmDialog({
            title: "Cancel this deployment?",
            description: "Apps not deployed yet stay as they are. One deploying goes back to its previous version.",
            okButton: "Cancel deployment",
            cancelButton: "Keep deploying",
            destructive: true,
        });
        if (!confirmed) return;
        await run(() => mutations.cancel.mutateAsync({ params }), "Deployment cancelled");
    };

    const unlink = async () => {
        const confirmed = await openConfirmDialog({
            title: "Unlink fastploy.yaml?",
            description: "Apps keep running and become editable here.",
            okButton: "Unlink",
        });
        if (!confirmed) return;
        if (await run(() => mutations.unlink.mutateAsync({ params }).then(() => true), "fastploy.yaml unlinked"))
            await navigate({ href: environmentPath(stack) });
    };

    const remove = async () => {
        const apps = appCount(stack.members.length);
        const confirmation = await openInputDialog({
            title: `Delete ${stack.name}?`,
            description: `Deletes ${apps} and their data. To keep them, unlink the file instead.`,
            fieldName: `Enter ${stack.name} to confirm`,
            placeholder: stack.name,
            confirmationValue: stack.name,
            okButton: `Delete ${apps}`,
            destructive: true,
        });
        if (confirmation !== stack.name) return;
        const deleted = await run(
            () => mutations.remove.mutateAsync({ params, query: { confirmationName: confirmation } }).then(() => true),
            "Deletion started",
        );
        if (deleted) await navigate({ href: environmentPath(stack) });
    };

    if (!canWrite) return null;

    return (
        <>
            <Button
                variant="outline"
                disabled={running}
                onClick={() => void run(() => mutations.plan.mutateAsync({ params }), "Plan updated")}
            >
                <Refresh /> Plan again
            </Button>
            <div className="flex items-center gap-1">
                <PrimaryAction
                    stack={stack}
                    running={running}
                    submitting={submitting}
                    onCancel={() => void cancel()}
                    onStart={() => void start()}
                    onApply={(planId) => void apply(planId)}
                />
                <StackLifecycleMenu
                    disabled={running}
                    workloadsDisabled={stopped || stack.members.length === 0}
                    onRestart={() => void restart()}
                    onStop={() => void stop()}
                    onUnlink={() => void unlink()}
                    onDelete={canDelete ? () => void remove() : undefined}
                />
            </div>
        </>
    );
}

/**
 * The Stack's main button: Cancel deployment while one runs, Start when stopped, else Deploy Stack, which applies the
 * plan, or Redeploy.
 */
function PrimaryAction({
    stack,
    running,
    submitting,
    onCancel,
    onStart,
    onApply,
}: {
    stack: StackActionState;
    running: boolean;
    submitting: boolean;
    onCancel: () => void;
    onStart: () => void;
    onApply: (planId: string) => void;
}) {
    if (stack.deployments.some(({ status }) => status === "PENDING" || status === "DEPLOYING"))
        return (
            <Button variant="outline" disabled={submitting} onClick={onCancel}>
                <Square />
                Cancel deployment
            </Button>
        );
    if (stack.desiredState === "STOPPED")
        return (
            <Button variant="brand" disabled={running || stack.members.length === 0} onClick={onStart}>
                <Play />
                Start
            </Button>
        );
    const plan = stack.plan;
    return (
        <Button variant="brand" disabled={!plan || !canApply(plan) || running} onClick={() => plan && onApply(plan.id)}>
            <ProductIcon.deployment />
            {plan?.services.some(({ action }) => action !== "unchanged") ? "Deploy Stack" : "Redeploy"}
        </Button>
    );
}

function StackLifecycleMenu({
    disabled,
    workloadsDisabled,
    onRestart,
    onStop,
    onUnlink,
    onDelete,
}: {
    disabled: boolean;
    /** Restart and stop need running Apps. */
    workloadsDisabled: boolean;
    onRestart: () => void;
    onStop: () => void;
    onUnlink: () => void;
    /** Only offered to people who may delete the Stack. */
    onDelete?: () => void;
}) {
    return (
        <DropdownMenu>
            <DropdownMenuTrigger asChild>
                <Button variant="ghost" size="icon" aria-label="Stack lifecycle actions" disabled={disabled}>
                    <MoreHorizontal />
                </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-52">
                <DropdownMenuItem disabled={workloadsDisabled} onClick={onRestart}>
                    <Restart /> Restart Apps
                </DropdownMenuItem>
                <DropdownMenuItem tone="destructive" disabled={workloadsDisabled} onClick={onStop}>
                    <Square /> Stop Stack
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem onClick={onUnlink}>
                    <Unlink /> Unlink fastploy.yaml
                </DropdownMenuItem>
                {onDelete && (
                    <DropdownMenuItem tone="destructive" onClick={onDelete}>
                        <Trash /> Delete Stack and Apps
                    </DropdownMenuItem>
                )}
            </DropdownMenuContent>
        </DropdownMenu>
    );
}

/** The Stack's changes through the API; each refreshes the Stack page and the canvas once it succeeds. */
function useStackMutations() {
    const options = { problems: "caller" } as const;
    return {
        apply: useApiMutation(appContracts.applyStackPlan, options),
        start: useApiMutation(appContracts.startStack, options),
        stop: useApiMutation(appContracts.stopStack, options),
        restart: useApiMutation(appContracts.restartStack, options),
        unlink: useApiMutation(appContracts.unlinkStack, options),
        plan: useApiMutation(appContracts.planStack, options),
        remove: useApiMutation(appContracts.deleteStack, options),
        cancel: useApiMutation(appContracts.cancelStackDeployment, options),
    };
}
