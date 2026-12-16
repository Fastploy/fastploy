import { useState } from "react";
import { toast } from "sonner";
import { appContracts } from "@/shared/contracts/app";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import { isDeleting } from "@/shared/status/registry";
import { useApiMutation } from "@/web/lib/api/use-api";
import { useDeployApp } from "@/web/lib/hooks/use-deploy-app";
import { usePermissions } from "@/web/lib/permissions/use-permissions";
import { useConfirmDialog, useDeploymentActivity, useInputDialog } from "@/web/lib/states/zustand.states";

const appCount = (count: number) => `${count} ${count === 1 ? "App" : "Apps"}`;

/** Databases and Apps with Volumes lose data when deleted, so deleting them asks for a typed confirmation. */
const holdsData = (item: AppExtendedModel) => item.appType !== "APP" || item.appVolumes.length > 0;

/** Whether the change went through; the toast after the batch says how many did not. */
const succeeded = (change: Promise<unknown>) =>
    change.then(
        () => true,
        () => false,
    );

/**
 * Deploy, start, stop or delete several Apps at once, as the phone's select mode does: one confirmation for the
 * batch, one toast after it that says how many failed, and `onDone` once the batch ran so the selection clears.
 * Deleted Apps leave the list at once through `removed`; the refreshed canvas may still be on its way.
 */
function useBulkAppActions(projectId: string, onDone: () => void) {
    const openDialog = useConfirmDialog((state) => state.openConfirmDialog);
    const openInputDialog = useInputDialog((state) => state.openInputDialog);
    const removeActivitiesForApp = useDeploymentActivity((state) => state.removeActivitiesForApp);
    const deletion = useApiMutation(appContracts.deleteApp, { problems: "caller" });
    const starting = useApiMutation(appContracts.startApp, { problems: "caller" });
    const stopping = useApiMutation(appContracts.stopApp, { problems: "caller" });
    const deployApp = useDeployApp();
    const [pending, setPending] = useState(false);
    const [removed, setRemoved] = useState<ReadonlySet<string>>(new Set());

    const runBulk = async (
        apps: AppExtendedModel[],
        verb: string,
        action: (item: AppExtendedModel) => Promise<boolean>,
    ) => {
        setPending(true);
        try {
            const results = await Promise.all(apps.map(action));
            const failed = results.filter((ok) => !ok).length;
            const done = results.length - failed;
            if (failed === 0) toast.success(`${verb} ${appCount(done)}`);
            else toast.error(`${verb} ${done} of ${results.length} Apps. ${failed} failed.`);
            onDone();
        } finally {
            setPending(false);
        }
    };

    /** A plain confirm, or the typed phrase when anything deleted holds data. */
    const confirmDelete = async (title: string, description: string, okButton: string, phrase?: string) => {
        if (!phrase) return openDialog({ title, description, okButton, destructive: true });
        const typed = await openInputDialog({
            title,
            description,
            fieldName: `Enter ${phrase} to confirm`,
            placeholder: phrase,
            confirmationValue: phrase,
            okButton,
            destructive: true,
        });
        return typed === phrase;
    };

    const deploy = (apps: AppExtendedModel[]) =>
        runBulk(apps, "Deploying", (item) =>
            deployApp(
                {
                    id: item.id,
                    name: item.name,
                    projectId,
                    projectName: item.project.name,
                    environmentId: item.environmentId,
                },
                false,
                { bulk: true },
            ),
        );

    const start = (apps: AppExtendedModel[]) =>
        runBulk(apps, "Started", (item) => succeeded(starting.mutateAsync({ params: { appId: item.id } })));

    const stop = async (apps: AppExtendedModel[]) => {
        const confirmed = await openDialog({
            title: `Stop ${appCount(apps.length)}?`,
            description: "Their Replicas shut down and they stop answering until you start them again.",
            okButton: "Stop Apps",
            destructive: true,
        });
        if (confirmed)
            await runBulk(apps, "Stopped", (item) => succeeded(stopping.mutateAsync({ params: { appId: item.id } })));
    };

    const remove = async (apps: AppExtendedModel[]) => {
        const count = appCount(apps.length);
        const confirmed = await confirmDelete(
            `Delete ${count}?`,
            `Deletes ${count}, their data and domains. This can't be undone.`,
            `Delete ${count}`,
            apps.some(holdsData) ? `delete ${count.toLowerCase()}` : undefined,
        );
        if (!confirmed) return;
        await runBulk(apps, "Deleted", async (item) => {
            const deleted = await succeeded(deletion.mutateAsync({ params: { appId: item.id } }));
            if (deleted) {
                removeActivitiesForApp(item.id);
                setRemoved((current) => new Set(current).add(item.id));
            }
            return deleted;
        });
    };

    return { pending, removed, deploy, start, stop, remove };
}

/**
 * The phone list's select mode: which Apps are picked, which may be (not being deleted, and the person may change
 * them), and the bulk actions on the pick. A finished batch ends the mode.
 */
export function useAppSelectMode(apps: AppExtendedModel[], projectId: string) {
    const { permissions } = usePermissions();
    const [active, setActive] = useState(false);
    const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
    const end = () => {
        setActive(false);
        setPicked(new Set());
    };
    const actions = useBulkAppActions(projectId, end);
    const visible = apps.filter((app) => !actions.removed.has(app.id));
    const canPick = (app: AppExtendedModel) =>
        !isDeleting(app) && !actions.removed.has(app.id) && permissions?.canWriteApp(app.id, projectId) === true;
    const toggle = (appId: string) =>
        setPicked((current) => {
            const next = new Set(current);
            if (!next.delete(appId)) next.add(appId);
            return next;
        });
    return {
        active,
        visible,
        canSelect: visible.some(canPick),
        canPick,
        isPicked: (appId: string) => picked.has(appId),
        selected: visible.filter((app) => picked.has(app.id) && canPick(app)),
        begin: () => setActive(true),
        end,
        toggle,
        ...actions,
    };
}

export type AppSelectMode = ReturnType<typeof useAppSelectMode>;
