import {
    IconCheck as Check,
    IconCopyFilled as Copy,
    IconFileDownloadFilled as FileExport,
    IconFileUploadFilled as FileImport,
    IconPencilFilled as Pencil,
    IconCirclePlusFilled as Plus,
    IconSelector as Selector,
    IconSettingsFilled as Settings2,
    IconTrashFilled as Trash,
} from "@tabler/icons-react";
import { useNavigate } from "@tanstack/react-router";
import { type ReactNode, useState } from "react";
import { appContracts } from "@/shared/contracts/app";
import type { CanvasEnvironment } from "@/shared/contracts/app/projects";
import type { ComputeOptionModel } from "@/shared/model/compute-management.model";
import type { EnvironmentType } from "@/shared/model/environment.model";
import type { GitHubInstallationViewModel } from "@/shared/model/github-app.model";
import type { ZeeliVaultLinkViewModel } from "@/shared/model/zeeli-vault.model";
import { CatchUtils } from "@/shared/utils/catch.utils";
import { environmentPath } from "@/shared/utils/dashboard-paths.utils";
import { enumLabel } from "@/shared/utils/enum-label.utils";
import { ChoiceSelect } from "@/web/components/custom/choice-select";
import { ProductIcon } from "@/web/components/custom/product-icons";
import { Button } from "@/web/components/ui/button";
import {
    Dialog,
    DialogBody,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from "@/web/components/ui/dialog";
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuSeparator,
    DropdownMenuTrigger,
} from "@/web/components/ui/dropdown-menu";
import { Input } from "@/web/components/ui/input";
import { Label } from "@/web/components/ui/label";
import { Link } from "@/web/components/ui/link";
import { Switch } from "@/web/components/ui/switch";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/web/components/ui/tooltip";
import { useApiMutation } from "@/web/lib/api/use-api";
import { useSearchParams } from "@/web/lib/hooks/use-search-params";
import { usePermissions } from "@/web/lib/permissions/use-permissions";
import { useConfirmDialog } from "@/web/lib/states/zustand.states";
import { Actions } from "@/web/lib/utils/actions.utils";
import { Toast } from "@/web/lib/utils/toast.utils";
import { SlotPortal } from "@/web/shell/slot-portal";
import { EditProjectDialog } from "../../projects/edit-project-dialog";
import { ExportToFileDialog } from "./export-to-file-dialog";
import { type NewMenuPage, useOpenNewMenu } from "./new-menu";
import { SharedVariablesDialog } from "./shared-variables-dialog";
import { useReturnedFromZeeliVault, ZeeliVaultSettings } from "./zeeli-vault-settings";

/** Where the switcher puts its Shared variables and Environment settings buttons, in the top bar. */
export const ENVIRONMENT_TOOLS_SLOT_ID = "environment-tools-slot";

const NO_INSTALLATIONS: GitHubInstallationViewModel[] = [];

/** The New menu's ways to make a Stack. */
type StackStart = Extract<NewMenuPage, "file" | "compose">;

/** The selected Environment when it has Apps and no fastploy.yaml declares them yet, so it can be exported. */
function exportableEnvironment(environment: EnvironmentOption | undefined, hasFileStack: boolean) {
    return environment && !hasFileStack && (environment.appCount ?? 0) > 0 ? environment : undefined;
}

type EnvironmentOption = Omit<CanvasEnvironment, "appCount"> & { appCount?: number };

export default function EnvironmentSwitcher({
    projectId,
    project,
    environments,
    computeResources,
    selectedEnvironmentId,
    canManage,
    zeeliVaultLink,
    githubInstallations = NO_INSTALLATIONS,
    fileStackHref,
}: {
    projectId: string;
    project: { id: string; name: string };
    environments: EnvironmentOption[];
    computeResources: ComputeOptionModel[];
    selectedEnvironmentId: string;
    canManage: boolean;
    zeeliVaultLink?: ZeeliVaultLinkViewModel | null;
    /** The organization's GitHub App installations, for exporting to a repository. */
    githubInstallations?: GitHubInstallationViewModel[];
    /** The page of the fastploy.yaml Stack that declares Apps of the selected Environment, when one does. */
    fileStackHref?: string;
}) {
    const navigate = useNavigate();
    // react-doctor-disable-next-line react-doctor/rerender-defer-reads-hook -- the router has no imperative snapshot of its search params; window.location misses a navigation in flight
    const searchParams = useSearchParams();
    const returnedFromZeeliVault = useReturnedFromZeeliVault(canManage);
    const [manageOpen, setManageOpen] = useState(returnedFromZeeliVault);
    const [variablesOpen, setVariablesOpen] = useState(false);
    const [renameOpen, setRenameOpen] = useState(false);
    const [exportOpen, setExportOpen] = useState(false);
    const selectedEnvironment = environments.find(({ id }) => id === selectedEnvironmentId);
    const exportable = exportableEnvironment(selectedEnvironment, fileStackHref !== undefined);

    const selectEnvironment = (environmentId: string) => {
        const params = new URLSearchParams(searchParams.toString());
        for (const key of ["logs", "import"]) params.delete(key);
        const href = `${environmentPath({ projectId, environmentId })}${params.size ? `?${params}` : ""}`;
        CatchUtils.detach(navigate({ href, replace: true, resetScroll: false }), "switch the Environment");
    };

    const create = useCreateEnvironment(projectId, computeResources, selectEnvironment);
    const manage = useManageEnvironment(environments, selectedEnvironment, selectEnvironment, () =>
        setManageOpen(false),
    );

    return (
        <>
            <EnvironmentToolbar
                environments={environments}
                selectedEnvironmentId={selectedEnvironmentId}
                canManage={canManage}
                onSelect={selectEnvironment}
                fileStackHref={fileStackHref}
                projectId={projectId}
                onCreate={() => create.start()}
                onDuplicate={() => create.start(selectedEnvironment)}
                onManage={() => setManageOpen(true)}
                onVariables={() => setVariablesOpen(true)}
                onRename={() => setRenameOpen(true)}
                canExport={Boolean(exportable)}
                onExport={() => setExportOpen(true)}
            />
            {canManage && (
                <SlotPortal id={ENVIRONMENT_TOOLS_SLOT_ID}>
                    <EnvironmentTool label="Shared variables" onClick={() => setVariablesOpen(true)}>
                        <ProductIcon.variables aria-hidden="true" />
                    </EnvironmentTool>
                    <EnvironmentTool label="Environment settings" onClick={() => setManageOpen(true)}>
                        <Settings2 aria-hidden="true" />
                    </EnvironmentTool>
                    <span className="vr" aria-hidden="true" />
                </SlotPortal>
            )}
            <ExportToFileDialog
                open={exportOpen}
                onOpenChange={setExportOpen}
                projectId={projectId}
                environment={exportable}
                installations={githubInstallations}
            />
            <EditProjectDialog existingItem={project} open={renameOpen} onOpenChange={setRenameOpen} />
            <SharedVariablesDialog
                environment={selectedEnvironment}
                open={variablesOpen}
                onOpenChange={setVariablesOpen}
            />
            <CreateEnvironmentDialog
                open={create.open}
                onOpenChange={create.setOpen}
                source={create.source}
                name={create.name}
                onNameChange={create.setName}
                type={create.type}
                onTypeChange={create.setType}
                computeId={create.computeId}
                onComputeChange={create.setComputeId}
                computeResources={computeResources}
                pending={create.pending}
                onSubmit={Actions.handler(create.submit)}
            />
            <ManageEnvironmentDialog
                open={manageOpen}
                onOpenChange={setManageOpen}
                environment={selectedEnvironment}
                pending={manage.pending}
                onProtectionChange={Actions.handler(manage.updateProtection)}
                onDelete={Actions.handler(manage.remove)}
                zeeliVaultLink={zeeliVaultLink}
            />
        </>
    );
}

/** Opens the canvas's New menu to make a Stack, for people who may add Apps to the Project. */
function useAddStack(projectId: string): ((page: StackStart) => void) | undefined {
    const { permissions } = usePermissions();
    const openNewMenu = useOpenNewMenu();
    return permissions?.canCreateApp(projectId) ? openNewMenu : undefined;
}

/**
 * A new Environment's form, empty or duplicating `source`, which opens the Environment once it is created. A
 * duplicate runs on the source's Compute unless someone picks another.
 */
function useCreateEnvironment(
    projectId: string,
    computeResources: ComputeOptionModel[],
    selectEnvironment: (id: string) => void,
) {
    const [open, setOpen] = useState(false);
    const [source, setSource] = useState<EnvironmentOption>();
    const [name, setName] = useState("");
    const [type, setType] = useState<EnvironmentType>("STAGING");
    const [computeId, setComputeId] = useState(computeResources[0]?.id ?? "");
    const create = useApiMutation(appContracts.createEnvironment, { problems: "caller" });
    const start = (from?: EnvironmentOption) => {
        setSource(from);
        setName("");
        setType("STAGING");
        if (from && computeResources.some(({ id }) => id === from.computeId)) setComputeId(from.computeId);
        setOpen(true);
    };
    const submit = async () => {
        const body = { name, type, computeId, projectId, copyFromEnvironmentId: source?.id };
        const environment = await Toast.fromMutation(
            () => create.mutateAsync({ body }),
            source ? "Environment duplicated" : "Environment created",
        );
        if (!environment) return;
        setOpen(false);
        setName("");
        selectEnvironment(environment.id);
    };
    const pending = create.isPending;
    return { open, setOpen, source, start, name, setName, type, setType, computeId, setComputeId, pending, submit };
}

/** Protecting and deleting the selected Environment; after a deletion another one opens, or the Projects page. */
function useManageEnvironment(
    environments: EnvironmentOption[],
    environment: EnvironmentOption | undefined,
    selectEnvironment: (id: string) => void,
    close: () => void,
) {
    const navigate = useNavigate();
    const protect = useApiMutation(appContracts.setEnvironmentProtection, { problems: "caller" });
    const deletion = useApiMutation(appContracts.deleteEnvironment, { problems: "caller" });
    const pending = protect.isPending || deletion.isPending;
    const updateProtection = async (protectedEnvironment: boolean) => {
        if (!environment) return;
        await Toast.fromMutation(
            () =>
                protect.mutateAsync({
                    params: { environmentId: environment.id },
                    body: { protected: protectedEnvironment },
                }),
            protectedEnvironment ? "Deletion protection on" : "Deletion protection off",
        );
    };
    // An Environment is deleted only once its Apps are gone, so a plain confirm is enough: nothing else goes with it.
    const remove = async () => {
        if (!environment) return;
        const confirmed = await useConfirmDialog.getState().openConfirmDialog({
            title: `Delete ${environment.name}?`,
            description: "It has no Apps, so only the Environment and its shared variables go.",
            okButton: "Delete Environment",
            destructive: true,
        });
        if (!confirmed) return;
        const deleted = await Toast.fromMutation(
            () =>
                deletion
                    .mutateAsync({
                        params: { environmentId: environment.id },
                        query: { confirmationName: environment.name },
                    })
                    .then(() => true),
            "Environment deleted",
        );
        if (!deleted) return;
        const fallback = environments.find(({ id }) => id !== environment.id);
        close();
        if (fallback) selectEnvironment(fallback.id);
        else await navigate({ href: "/projects" });
    };
    return { pending, updateProtection, remove };
}

/** One of the Environment's tools in the top bar: an icon button named by its tooltip. */
function EnvironmentTool({ label, onClick, children }: { label: string; onClick: () => void; children: ReactNode }) {
    return (
        <Tooltip>
            <TooltipTrigger asChild>
                <button type="button" className="icon-btn sm" aria-label={label} onClick={onClick}>
                    {children}
                </button>
            </TooltipTrigger>
            <TooltipContent>{label}</TooltipContent>
        </Tooltip>
    );
}

/**
 * The Environment's fastploy.yaml Stack; without one, the ways to make a Stack for people who may add Apps: New on its
 * fastploy.yaml page, or the Compose import.
 */
function StackItems({ fileStackHref, projectId }: { fileStackHref?: string; projectId: string }) {
    const onAddStack = useAddStack(projectId);
    if (fileStackHref)
        return (
            <>
                <DropdownMenuSeparator />
                <DropdownMenuItem asChild>
                    <Link href={fileStackHref}>
                        <ProductIcon.stack /> fastploy.yaml Stack
                    </Link>
                </DropdownMenuItem>
            </>
        );
    if (!onAddStack) return null;
    return (
        <>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => onAddStack("file")}>
                <ProductIcon.stack /> Add a fastploy.yaml Stack
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => onAddStack("compose")}>
                <FileImport /> Import Compose
            </DropdownMenuItem>
        </>
    );
}

/** The current Environment as the trail's last crumb; switching, creating and settings live inside it. */
function EnvironmentToolbar({
    environments,
    selectedEnvironmentId,
    canManage,
    onSelect,
    fileStackHref,
    projectId,
    onCreate,
    onDuplicate,
    onManage,
    onVariables,
    onRename,
    canExport,
    onExport,
}: {
    environments: EnvironmentOption[];
    selectedEnvironmentId: string;
    canManage: boolean;
    onSelect: (id: string) => void;
    fileStackHref?: string;
    projectId: string;
    onCreate: () => void;
    /** Opens the new Environment's form as a copy of the selected one. */
    onDuplicate: () => void;
    onManage: () => void;
    onVariables: () => void;
    onRename: () => void;
    /** The Environment's Apps are in no fastploy.yaml yet, so it can be exported to one. */
    canExport: boolean;
    onExport: () => void;
}) {
    const selected = environments.find(({ id }) => id === selectedEnvironmentId);
    // Non-modal so the dialogs opened from its items get focus and pointer events back.
    return (
        <DropdownMenu modal={false}>
            <DropdownMenuTrigger asChild>
                <button type="button" className="here keep" aria-label={`Environment: ${selected?.name ?? "none"}`}>
                    <span className="truncate">{selected?.name ?? "Select Environment"}</span>
                    <Selector aria-hidden="true" />
                </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="min-w-56">
                {environments.map((environment) => (
                    <DropdownMenuItem key={environment.id} onSelect={() => onSelect(environment.id)}>
                        <span className="min-w-0 flex-1">
                            <span className="block truncate" title={environment.name}>
                                {environment.name}
                            </span>
                            <span className="block truncate text-copy-13 text-muted-foreground">
                                {enumLabel(environment.type)} · Compute {environment.compute.name}
                            </span>
                        </span>
                        {environment.id === selectedEnvironmentId && <Check className="text-foreground" />}
                    </DropdownMenuItem>
                ))}
                <StackItems fileStackHref={fileStackHref} projectId={projectId} />
                {canManage && (
                    <>
                        <DropdownMenuSeparator />
                        <DropdownMenuItem onSelect={onCreate}>
                            <Plus /> New Environment
                        </DropdownMenuItem>
                        {selected && (
                            <DropdownMenuItem onSelect={onDuplicate}>
                                <Copy /> Duplicate Environment
                            </DropdownMenuItem>
                        )}
                        <DropdownMenuItem onSelect={onVariables}>
                            <ProductIcon.variables /> Shared variables
                        </DropdownMenuItem>
                        <DropdownMenuItem onSelect={onManage}>
                            <Settings2 /> Environment settings
                        </DropdownMenuItem>
                        {canExport && (
                            <DropdownMenuItem onSelect={onExport}>
                                <FileExport /> Export to fastploy.yaml
                            </DropdownMenuItem>
                        )}
                        <DropdownMenuSeparator />
                        <DropdownMenuItem onSelect={onRename}>
                            <Pencil /> Rename Project
                        </DropdownMenuItem>
                    </>
                )}
            </DropdownMenuContent>
        </DropdownMenu>
    );
}

function CreateEnvironmentDialog({
    open,
    onOpenChange,
    source,
    name,
    onNameChange,
    type,
    onTypeChange,
    computeId,
    onComputeChange,
    computeResources,
    pending,
    onSubmit,
}: {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    /** The Environment this one copies, if any. */
    source?: EnvironmentOption;
    name: string;
    onNameChange: (name: string) => void;
    type: EnvironmentType;
    onTypeChange: (type: EnvironmentType) => void;
    computeId: string;
    onComputeChange: (id: string) => void;
    computeResources: ComputeOptionModel[];
    pending: boolean;
    onSubmit: () => void;
}) {
    return (
        <Dialog open={open} onOpenChange={onOpenChange}>
            <DialogContent size="sm">
                <DialogHeader>
                    <DialogTitle>{source ? `Duplicate ${source.name}` : "New Environment"}</DialogTitle>
                    {source && (
                        <DialogDescription>
                            Copies its Apps with their settings and variables, empty Volumes and its shared variables.
                            Data, domains and Deployments stay behind. Auto-deploy is off on the copies.
                        </DialogDescription>
                    )}
                </DialogHeader>
                <form
                    className="contents"
                    onSubmit={(event) => {
                        event.preventDefault();
                        if (!pending && name.trim() && computeId) onSubmit();
                    }}
                >
                    <DialogBody className="space-y-6">
                        <div className="flex flex-col gap-3">
                            <Label htmlFor="environment-name">Name</Label>
                            <Input
                                id="environment-name"
                                value={name}
                                onChange={(event) => onNameChange(event.target.value)}
                                placeholder="Staging"
                            />
                        </div>
                        <div className="flex flex-col gap-3">
                            <Label>Type</Label>
                            <ChoiceSelect
                                value={type}
                                onValueChange={(value) => onTypeChange(value as EnvironmentType)}
                                options={[
                                    { value: "PRODUCTION", label: "Production" },
                                    { value: "STAGING", label: "Staging" },
                                    { value: "DEVELOPMENT", label: "Development" },
                                    { value: "CUSTOM", label: "Custom" },
                                ]}
                            />
                        </div>
                        <div className="flex flex-col gap-3">
                            <Label>Runs on</Label>
                            <ChoiceSelect
                                value={computeId}
                                onValueChange={onComputeChange}
                                placeholder="Select Compute"
                                options={[...computeResources.map(({ id, name }) => ({ value: id, label: name }))]}
                            />
                        </div>
                    </DialogBody>
                    <DialogFooter>
                        <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
                            Cancel
                        </Button>
                        <Button type="submit" disabled={pending || !name.trim() || !computeId}>
                            <CreateLabel pending={pending} duplicate={Boolean(source)} />
                        </Button>
                    </DialogFooter>
                </form>
            </DialogContent>
        </Dialog>
    );
}

function ManageEnvironmentDialog({
    open,
    onOpenChange,
    environment,
    pending,
    onProtectionChange,
    onDelete,
    zeeliVaultLink,
}: {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    environment?: EnvironmentOption;
    pending: boolean;
    onProtectionChange: (value: boolean) => void;
    onDelete: () => void;
    zeeliVaultLink?: ZeeliVaultLinkViewModel | null;
}) {
    return (
        <Dialog open={open} onOpenChange={onOpenChange}>
            <DialogContent size="sm">
                <DialogHeader>
                    <DialogTitle>{environment?.name} settings</DialogTitle>
                    <DialogDescription>
                        {environment
                            ? `${enumLabel(environment.type)} · runs on Compute ${environment.compute.name}`
                            : null}
                    </DialogDescription>
                </DialogHeader>
                <DialogBody className="space-y-6">
                    <div className="flex items-center justify-between gap-6 rounded-lg border bg-card p-4">
                        <div className="min-w-0 space-y-1">
                            <Label htmlFor="environment-protection">Deletion protection</Label>
                            <p className="text-copy-13 text-muted-foreground">
                                Prevents deleting it. Turns on when an App first deploys here.
                            </p>
                        </div>
                        <Switch
                            id="environment-protection"
                            checked={environment?.protected ?? false}
                            onCheckedChange={onProtectionChange}
                            disabled={pending}
                        />
                    </div>
                    {environment && (
                        <ZeeliVaultSettings
                            environmentId={environment.id}
                            environmentName={environment.name}
                            link={zeeliVaultLink}
                        />
                    )}
                    {environment && (
                        <DeleteEnvironmentForm environment={environment} pending={pending} onDelete={onDelete} />
                    )}
                </DialogBody>
            </DialogContent>
        </Dialog>
    );
}

/** What stops the Environment from being deleted: its deletion protection, then its Apps. */
function deletionBlocker({ protected: locked, appCount = 0 }: EnvironmentOption) {
    if (locked) return "Turn off deletion protection to delete this Environment.";
    if (appCount > 0) return `Delete its ${appCount} ${appCount === 1 ? "App" : "Apps"} first.`;
    return undefined;
}

function DeleteEnvironmentForm({
    environment,
    pending,
    onDelete,
}: {
    environment: EnvironmentOption;
    pending: boolean;
    onDelete: () => void;
}) {
    const blocker = deletionBlocker(environment);
    const deleteDisabled = pending || Boolean(blocker);
    return (
        <form
            className="space-y-3 rounded-lg border border-destructive/40 p-3"
            onSubmit={(event) => {
                event.preventDefault();
                if (!deleteDisabled) onDelete();
            }}
        >
            <div>
                <p className="text-label-14">Delete Environment</p>
                {blocker && <p className="text-copy-13 text-muted-foreground">{blocker}</p>}
            </div>
            <Button type="submit" variant="destructive" disabled={deleteDisabled}>
                <Trash /> Delete Environment
            </Button>
        </form>
    );
}

function CreateLabel({ pending, duplicate }: { pending: boolean; duplicate: boolean }) {
    if (duplicate) return pending ? "Duplicating…" : "Duplicate Environment";
    return pending ? "Creating…" : "Create Environment";
}
