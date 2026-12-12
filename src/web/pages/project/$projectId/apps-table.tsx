import {
    IconPencil as Edit2,
    IconDots as MoreHorizontal,
    IconPlayerPlay as Play,
    IconRocket as Rocket,
    IconPlayerStop as Square,
    IconTrash as Trash,
    IconX as X,
} from "@tabler/icons-react";
import { useMemo, useState } from "react";
import { toast } from "sonner";
import { appContracts } from "@/shared/contracts/app";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import { isDeleting } from "@/shared/status/registry";
import { appPath, environmentPath } from "@/shared/utils/dashboard-paths.utils";
import { AppNodeLogo } from "@/web/components/custom/app-node-logo";
import AppStatusIndicator from "@/web/components/custom/app-status-indicator";
import { formatCores, formatMegabytes } from "@/web/components/custom/resource-inputs.utils";
import { SimpleDataTable } from "@/web/components/custom/simple-data-table";
import { Button } from "@/web/components/ui/button";
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuSeparator,
    DropdownMenuTrigger,
} from "@/web/components/ui/dropdown-menu";
import { StatusBadge } from "@/web/components/ui/status-badge";
import { useApiMutation } from "@/web/lib/api/use-api";
import { useDateFormat } from "@/web/lib/hooks/use-date-format";
import { useDeployApp } from "@/web/lib/hooks/use-deploy-app";
import type { Permissions } from "@/web/lib/permissions/use-permissions";
import { useConfirmDialog, useDeploymentActivity, useInputDialog } from "@/web/lib/states/zustand.states";
import { appKindLabel } from "@/web/lib/utils/app-source.utils";
import { Toast } from "@/web/lib/utils/toast.utils";
import { isTakingLastBackup } from "./app-deletion.utils";
import { EditAppDialog } from "./edit-app-dialog";

const appCount = (count: number) => `${count} ${count === 1 ? "App" : "Apps"}`;

/** Databases and Apps with Volumes lose data when deleted, so deleting them asks for a typed confirmation. */
const holdsData = (item: AppExtendedModel) => item.appType !== "APP" || item.appVolumes.length > 0;

export default function AppTable({
    app,
    projectId,
    permissions,
}: {
    app: AppExtendedModel[];
    projectId: string;
    permissions: Permissions | undefined;
}) {
    const { formatDateTime } = useDateFormat();
    const openDialog = useConfirmDialog((state) => state.openConfirmDialog);
    const openInputDialog = useInputDialog((state) => state.openInputDialog);
    const removeActivitiesForApp = useDeploymentActivity((state) => state.removeActivitiesForApp);
    const deletion = useApiMutation(appContracts.deleteApp, { problems: "caller" });
    const starting = useApiMutation(appContracts.startApp, { problems: "caller" });
    const stopping = useApiMutation(appContracts.stopApp, { problems: "caller" });
    /** Whether the change went through; the toast after the batch says how many did not. */
    const succeeded = (change: Promise<unknown>) =>
        change.then(
            () => true,
            () => false,
        );
    const deleteApp = (appId: string) =>
        deletion.mutateAsync({ params: { appId } }).then(
            () => true,
            () => false,
        );
    const deployApp = useDeployApp();
    const [selected, setSelected] = useState<AppExtendedModel[]>([]);
    // Remounting the table is how a finished bulk action clears the selection.
    const [selectionKey, setSelectionKey] = useState(0);
    const [bulkPending, setBulkPending] = useState(false);
    // Deleted Apps leave the list at once; the refreshed page may still be on its way.
    const [removed, setRemoved] = useState<ReadonlySet<string>>(new Set());
    // Stable between renders: the table reports its selection whenever this array changes.
    const visible = useMemo(() => app.filter((item) => !removed.has(item.id)), [app, removed]);
    const markRemoved = (id: string) => {
        removeActivitiesForApp(id);
        setRemoved((current) => new Set(current).add(id));
    };
    const selectable = visible.filter(
        (item) => !item.deletionStatus && permissions?.canWriteApp(item.id, projectId) === true,
    );
    const selectableIds = new Set(selectable.map(({ id }) => id));
    const selectedApps = selected.filter((item) => selectableIds.has(item.id));

    const runBulk = async (verb: string, action: (item: AppExtendedModel) => Promise<boolean>) => {
        setBulkPending(true);
        try {
            const results = await Promise.all(selectedApps.map(action));
            const failed = results.filter((ok) => !ok).length;
            const done = results.length - failed;
            if (failed === 0) toast.success(`${verb} ${appCount(done)}`);
            else toast.error(`${verb} ${done} of ${results.length} Apps. ${failed} failed.`);
            setSelected([]);
            setSelectionKey((key) => key + 1);
        } finally {
            setBulkPending(false);
        }
    };
    const bulkDeploy = () =>
        runBulk("Deploying", (item) =>
            deployApp(
                {
                    id: item.id,
                    name: item.name,
                    projectId,
                    projectName: item.project.name,
                    environmentId: item.environmentId,
                    sourceType: item.sourceType,
                },
                false,
                { bulk: true },
            ),
        );
    const bulkStart = () =>
        runBulk("Started", (item) => succeeded(starting.mutateAsync({ params: { appId: item.id } })));
    const bulkStop = async () => {
        const confirmed = await openDialog({
            title: `Stop ${selectedApps.length} ${selectedApps.length === 1 ? "App" : "Apps"}?`,
            description: "Their Replicas shut down and they stop answering until you start them again.",
            okButton: "Stop Apps",
            destructive: true,
        });
        if (confirmed)
            await runBulk("Stopped", (item) => succeeded(stopping.mutateAsync({ params: { appId: item.id } })));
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

    const bulkDelete = async () => {
        const apps = appCount(selectedApps.length);
        const confirmed = await confirmDelete(
            `Delete ${apps}?`,
            `Deletes ${apps}, their data and domains. This can't be undone.`,
            `Delete ${apps}`,
            selectedApps.some(holdsData) ? `delete ${apps.toLowerCase()}` : undefined,
        );
        if (!confirmed) return;
        await runBulk("Deleted", async (item) => {
            const deleted = await deleteApp(item.id);
            if (deleted) markRemoved(item.id);
            return deleted;
        });
    };

    const requestDeletion = async (item: AppExtendedModel) => {
        const retry = item.deletionStatus === "FAILED";
        const result = await confirmDelete(
            retry ? `Retry deleting ${item.name}?` : `Delete ${item.name}?`,
            `Deletes ${item.name}, its data and its domains. This can't be undone.`,
            retry ? "Retry deletion" : "Delete App",
            !retry && holdsData(item) ? item.name : undefined,
        );
        if (!result) return;
        const deleted = await Toast.fromMutation(() =>
            deletion.mutateAsync({ params: { appId: item.id } }).then(() => true),
        );
        if (deleted) markRemoved(item.id);
    };

    return (
        <div className="space-y-3">
            {selectedApps.length > 0 && (
                <div
                    role="toolbar"
                    aria-label="Selected Apps"
                    className="flex flex-wrap items-center gap-2 rounded-lg border bg-surface-hover/60 px-3 py-2"
                >
                    <span className="mr-auto text-label-13">
                        {selectedApps.length} {selectedApps.length === 1 ? "App" : "Apps"} selected
                    </span>
                    <Button size="sm" variant="brand" disabled={bulkPending} onClick={() => void bulkDeploy()}>
                        <Rocket /> Deploy
                    </Button>
                    <Button size="sm" variant="outline" disabled={bulkPending} onClick={() => void bulkStart()}>
                        <Play className="text-success" /> Start
                    </Button>
                    <Button size="sm" variant="outline" disabled={bulkPending} onClick={() => void bulkStop()}>
                        <Square className="text-danger" /> Stop
                    </Button>
                    <Button
                        size="sm"
                        variant="outline"
                        className="text-danger hover:text-danger"
                        disabled={bulkPending}
                        onClick={() => void bulkDelete()}
                    >
                        <Trash /> Delete
                    </Button>
                    <Button
                        size="icon"
                        variant="ghost"
                        aria-label="Clear selection"
                        disabled={bulkPending}
                        onClick={() => {
                            setSelected([]);
                            setSelectionKey((key) => key + 1);
                        }}
                    >
                        <X />
                    </Button>
                </div>
            )}
            <SimpleDataTable
                key={selectionKey}
                showSelectCheckbox={selectable.length > 1}
                onRowSelectionUpdate={setSelected}
                columns={[
                    ["id", "ID", false, (item) => <span className="font-mono text-xs">{item.id}</span>],
                    [
                        "name",
                        "Name",
                        true,
                        (item) => (
                            <span className="flex items-center gap-3">
                                <AppNodeLogo app={item} label={item.name} className="size-8 rounded-md" />
                                <span className="min-w-0">
                                    <span className="block truncate font-medium" title={item.name}>
                                        {item.name}
                                    </span>
                                    <span className="block truncate text-xs text-muted-foreground">
                                        {item.previewPullRequest
                                            ? `Preview of pull request #${item.previewPullRequest}`
                                            : appKindLabel(item)}
                                    </span>
                                </span>
                            </span>
                        ),
                    ],
                    ["sourceType", "Source", false, (item) => appKindLabel(item)],
                    ["replicas", "Replicas", false, (item) => <span className="tabular-nums">{item.replicas}</span>],
                    [
                        "memoryReservation",
                        "Memory",
                        false,
                        (item) => (
                            <span className="tabular-nums">{optional(item.memoryReservation, formatMegabytes)}</span>
                        ),
                    ],
                    [
                        "cpuReservation",
                        "CPU",
                        false,
                        (item) => <span className="tabular-nums">{optional(item.cpuReservation, formatCores)}</span>,
                    ],
                    [
                        "memoryLimit",
                        "Memory cap",
                        false,
                        (item) => <span className="tabular-nums">{optional(item.memoryLimit, formatMegabytes)}</span>,
                    ],
                    [
                        "cpuLimit",
                        "CPU cap",
                        false,
                        (item) => <span className="tabular-nums">{optional(item.cpuLimit, formatCores)}</span>,
                    ],
                    ["status", "Status", true, (item) => <AppRowStatus item={item} />],
                    [
                        "domain",
                        "Domain",
                        true,
                        (item) => {
                            const domain = item.domains.find(({ status }) => status === "ACTIVE") ?? item.domains[0];
                            return domain ? (
                                <span className="font-mono text-copy-13 text-muted-foreground">{domain.hostname}</span>
                            ) : (
                                <span className="text-copy-13 text-muted-foreground">Private</span>
                            );
                        },
                    ],
                    ["createdAt", "Created", false, (item) => formatDateTime(item.createdAt)],
                ]}
                data={visible}
                onItemClickLink={(item) => {
                    const environment = { projectId, environmentId: item.environmentId };
                    return item.deletionStatus
                        ? environmentPath(environment)
                        : appPath({ ...environment, appId: item.id });
                }}
                actionCol={(item) => (
                    <AppRowMenu
                        item={item}
                        projectId={projectId}
                        canRename={permissions?.canCreateApp(projectId) === true}
                        canDelete={permissions?.canDeleteApp(projectId) === true}
                        onDelete={() => void requestDeletion(item)}
                    />
                )}
            />
        </div>
    );
}

/** A resource that may be unset, such as an App without a memory cap. */
function optional(value: number | null | undefined, format: (value: number) => string) {
    return value === null || value === undefined ? "" : format(value);
}

/** The App's live status, or its deletion: under way, or failed with the reason. */
function AppRowStatus({ item }: { item: AppExtendedModel }) {
    if (!item.deletionStatus) return <AppStatusIndicator appId={item.id} showLabel />;
    if (isDeleting(item))
        return <StatusBadge tone="info">{isTakingLastBackup(item) ? "Taking a last backup…" : "Deleting"}</StatusBadge>;
    return (
        <span className="block space-y-1">
            <StatusBadge tone="destructive">Deletion failed</StatusBadge>
            {item.deletionError && (
                <span className="block max-w-72 truncate text-copy-13 text-danger" title={item.deletionError}>
                    {item.deletionError}
                </span>
            )}
        </span>
    );
}

function AppRowMenu({
    item,
    projectId,
    canRename,
    canDelete,
    onDelete,
}: {
    item: AppExtendedModel;
    projectId: string;
    canRename: boolean;
    canDelete: boolean;
    onDelete: () => void;
}) {
    return (
        <div className="flex">
            <div className="flex-1"></div>
            <DropdownMenu>
                <DropdownMenuTrigger asChild>
                    <Button variant="ghost" size="icon" aria-label={`Open ${item.name} menu`}>
                        <MoreHorizontal />
                    </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                    {canRename && (
                        <EditAppDialog projectId={projectId} environmentId={item.environmentId} existingItem={item}>
                            <DropdownMenuItem disabled={Boolean(item.deletionStatus)}>
                                <Edit2 /> <span>Rename App</span>
                            </DropdownMenuItem>
                        </EditAppDialog>
                    )}
                    {canRename && canDelete && <DropdownMenuSeparator />}
                    {canDelete && (
                        <DropdownMenuItem tone="destructive" disabled={isDeleting(item)} onClick={onDelete}>
                            <Trash />
                            <span>{item.deletionStatus === "FAILED" ? "Retry deletion" : "Delete App"}</span>
                        </DropdownMenuItem>
                    )}
                </DropdownMenuContent>
            </DropdownMenu>
        </div>
    );
}
