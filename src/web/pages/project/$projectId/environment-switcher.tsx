import {
    IconCheck as Check,
    IconChevronDown as ChevronDown,
    IconFileExport as FileExport,
    IconPencil as Pencil,
    IconPlus as Plus,
    IconSettings as Settings2,
    IconTrash as Trash,
    IconVariable as Variable,
} from "@tabler/icons-react";
import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";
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
import { ConfirmByName } from "@/web/components/custom/confirm-by-name";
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
import { Switch } from "@/web/components/ui/switch";
import { useApiMutation } from "@/web/lib/api/use-api";
import { useSearchParams } from "@/web/lib/hooks/use-search-params";
import { Actions } from "@/web/lib/utils/actions.utils";
import { Toast } from "@/web/lib/utils/toast.utils";
import { cn } from "@/web/lib/utils/utils";
import { EditProjectDialog } from "../../projects/edit-project-dialog";
import { ExportToFileDialog } from "./export-to-file-dialog";
import { SharedVariablesDialog } from "./shared-variables-dialog";
import { useReturnedFromZeeliVault, ZeeliVaultSettings } from "./zeeli-vault-settings";

const NO_INSTALLATIONS: GitHubInstallationViewModel[] = [];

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
    hasFileStack = false,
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
    /** A fastploy.yaml Stack already declares Apps of the selected Environment. */
    hasFileStack?: boolean;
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
    const exportable = exportableEnvironment(selectedEnvironment, hasFileStack);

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
                onCreate={() => create.setOpen(true)}
                onManage={() => setManageOpen(true)}
                onVariables={() => setVariablesOpen(true)}
                onRename={() => setRenameOpen(true)}
                canExport={Boolean(exportable)}
                onExport={() => setExportOpen(true)}
            />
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
                confirmationName={manage.confirmationName}
                onConfirmationChange={manage.setConfirmationName}
                onProtectionChange={Actions.handler(manage.updateProtection)}
                onDelete={Actions.handler(manage.remove)}
                zeeliVaultLink={zeeliVaultLink}
            />
        </>
    );
}

/** A new Environment's form, which opens the Environment once it is created. */
function useCreateEnvironment(
    projectId: string,
    computeResources: ComputeOptionModel[],
    selectEnvironment: (id: string) => void,
) {
    const [open, setOpen] = useState(false);
    const [name, setName] = useState("");
    const [type, setType] = useState<EnvironmentType>("STAGING");
    const [computeId, setComputeId] = useState(computeResources[0]?.id ?? "");
    const create = useApiMutation(appContracts.createEnvironment, { problems: "caller" });
    const submit = async () => {
        const environment = await Toast.fromMutation(
            () => create.mutateAsync({ body: { name, type, computeId, projectId } }),
            "Environment created",
        );
        if (!environment) return;
        setOpen(false);
        setName("");
        selectEnvironment(environment.id);
    };
    const pending = create.isPending;
    return { open, setOpen, name, setName, type, setType, computeId, setComputeId, pending, submit };
}

/** Protecting and deleting the selected Environment; after a deletion another one opens, or the Projects page. */
function useManageEnvironment(
    environments: EnvironmentOption[],
    environment: EnvironmentOption | undefined,
    selectEnvironment: (id: string) => void,
    close: () => void,
) {
    const navigate = useNavigate();
    const [confirmationName, setConfirmationName] = useState("");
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
    const remove = async () => {
        if (!environment) return;
        const deleted = await Toast.fromMutation(
            () =>
                deletion
                    .mutateAsync({ params: { environmentId: environment.id }, query: { confirmationName } })
                    .then(() => true),
            "Environment deleted",
        );
        if (!deleted) return;
        const fallback = environments.find(({ id }) => id !== environment.id);
        close();
        setConfirmationName("");
        if (fallback) selectEnvironment(fallback.id);
        else await navigate({ href: "/projects" });
    };
    return { pending, confirmationName, setConfirmationName, updateProtection, remove };
}

/** The current Environment as a chip beside the Project name; switching, creating and settings live inside it. */
function EnvironmentToolbar({
    environments,
    selectedEnvironmentId,
    canManage,
    onSelect,
    onCreate,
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
    onCreate: () => void;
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
                <Button
                    variant="ghost"
                    size="sm"
                    // The Project's only Environment stays in the trail as a compact chip.
                    className={cn(
                        "h-7 gap-1 px-2 text-label-14",
                        environments.length === 1 && "h-6 rounded-chip border text-label-12",
                    )}
                    aria-label={`Environment: ${selected?.name ?? "none"}`}
                >
                    {selected?.name ?? "Select Environment"}
                    <ChevronDown className="text-muted-foreground" />
                </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="min-w-56">
                {environments.map((environment) => (
                    <DropdownMenuItem key={environment.id} onSelect={() => onSelect(environment.id)}>
                        <span className="min-w-0 flex-1">
                            <span className="block truncate" title={environment.name}>
                                {environment.name}
                            </span>
                            <span className="block truncate text-copy-13 text-muted-foreground">
                                {enumLabel(environment.type)} · {environment.compute.name}
                            </span>
                        </span>
                        {environment.id === selectedEnvironmentId && <Check className="text-foreground" />}
                    </DropdownMenuItem>
                ))}
                {canManage && (
                    <>
                        <DropdownMenuSeparator />
                        <DropdownMenuItem onSelect={onCreate}>
                            <Plus /> New Environment
                        </DropdownMenuItem>
                        <DropdownMenuItem onSelect={onVariables}>
                            <Variable /> Shared variables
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
                    <DialogTitle>New Environment</DialogTitle>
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
                            {pending ? "Creating…" : "Create Environment"}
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
    confirmationName,
    onConfirmationChange,
    onProtectionChange,
    onDelete,
    zeeliVaultLink,
}: {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    environment?: EnvironmentOption;
    pending: boolean;
    confirmationName: string;
    onConfirmationChange: (name: string) => void;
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
                        {environment ? `${enumLabel(environment.type)} · runs on ${environment.compute.name}` : null}
                    </DialogDescription>
                </DialogHeader>
                <DialogBody className="space-y-6">
                    <div className="flex items-center justify-between gap-6 rounded-lg border bg-card p-4">
                        <div className="min-w-0 space-y-1">
                            <Label htmlFor="environment-protection">Deletion protection</Label>
                            <p className="text-copy-13 text-muted-foreground">Prevents deleting it.</p>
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
                        <DeleteEnvironmentForm
                            environment={environment}
                            pending={pending}
                            confirmationName={confirmationName}
                            onConfirmationChange={onConfirmationChange}
                            onDelete={onDelete}
                        />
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
    confirmationName,
    onConfirmationChange,
    onDelete,
}: {
    environment: EnvironmentOption;
    pending: boolean;
    confirmationName: string;
    onConfirmationChange: (name: string) => void;
    onDelete: () => void;
}) {
    const blocker = deletionBlocker(environment);
    const deleteDisabled = pending || Boolean(blocker) || confirmationName !== environment.name;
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
            <ConfirmByName
                id="environment-confirmation"
                name={environment.name}
                value={confirmationName}
                onChange={onConfirmationChange}
                disabled={Boolean(blocker)}
            />
            <Button type="submit" variant="destructive" disabled={deleteDisabled}>
                <Trash /> Delete Environment
            </Button>
        </form>
    );
}
