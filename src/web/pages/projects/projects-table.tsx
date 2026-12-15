import {
    IconPencil as Edit2,
    IconPlus,
    IconLock as LockIcon,
    IconDots as MoreHorizontal,
    IconFolder as ProjectIcon,
    IconTrash as Trash,
    IconLockOpen as UnlockedIcon,
} from "@tabler/icons-react";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { appContracts } from "@/shared/contracts/app";
import type { ProjectSummary as ProjectSummaryModel } from "@/shared/contracts/app/projects";
import type { ComputeOptionModel } from "@/shared/model/compute-management.model";
import type { ProjectDeletionModel } from "@/shared/model/project-extended.model";
import { CatchUtils } from "@/shared/utils/catch.utils";
import { projectPath } from "@/shared/utils/dashboard-paths.utils";
import { ConfirmByName } from "@/web/components/custom/confirm-by-name";
import { DeletingIcon } from "@/web/components/custom/deleting-icon";
import EmptyState from "@/web/components/custom/empty-state";
import { MultiStateProgress } from "@/web/components/custom/multi-state-progress";
import ProjectStatusIndicator, { useProjectAppCount } from "@/web/components/custom/project-status-indicator";
import { SearchInput } from "@/web/components/custom/search-input";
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
import { Link } from "@/web/components/ui/link";
import { LIST_ROW_LINK, ListRow, ListRowGroup } from "@/web/components/ui/list-row";
import { StatusBadge } from "@/web/components/ui/status-badge";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { useApiMutation } from "@/web/lib/api/use-api";
import { usePagedItems } from "@/web/lib/hooks/use-paged-items";
import { useSearchParams } from "@/web/lib/hooks/use-search-params";
import { Actions } from "@/web/lib/utils/actions.utils";
import { Toast } from "@/web/lib/utils/toast.utils";
import { cn } from "@/web/lib/utils/utils";
import { EditProjectDialog } from "./edit-project-dialog";

/** Lists at or below this length skip the search field. */
const SEARCH_THRESHOLD = 8;

/** Every Project as one dense row, so the page stays calm with dozens of them. */
export default function ProjectsTable({
    data,
    isAdmin,
    computeResources,
}: {
    data: ProjectSummaryModel[];
    /** Owners and admins create, rename and delete Projects. */
    isAdmin: boolean;
    computeResources: ComputeOptionModel[];
}) {
    const navigate = useNavigate();
    const pathname = useLocation({ select: (location) => location.pathname });
    const searchParams = useSearchParams();
    const [projectToDelete, setProjectToDelete] = useState<{
        project: ProjectSummaryModel;
        withoutLastBackup: boolean;
    }>();
    const [projectToEdit, setProjectToEdit] = useState<ProjectSummaryModel>();
    const [search, setSearch] = useState("");
    const filteredProjects = data.filter((project) => project.name.toLowerCase().includes(search.toLowerCase()));
    useDeletedToasts(data);

    const projectMenu = (item: ProjectSummaryModel) =>
        isAdmin && (
            <ProjectMenu
                project={item}
                onEdit={() => setProjectToEdit(item)}
                onDelete={() => setProjectToDelete({ project: item, withoutLastBackup: false })}
            />
        );
    const closeNewProject = () => {
        const params = new URLSearchParams(searchParams.toString());
        params.delete("new");
        CatchUtils.detach(
            navigate({ href: `${pathname}?${params}`, replace: true, resetScroll: false }),
            "close the new Project form",
        );
    };

    return (
        <>
            {data.length > SEARCH_THRESHOLD && (
                <SearchInput
                    value={search}
                    onChange={(event) => setSearch(event.target.value)}
                    placeholder="Search Projects…"
                    containerClassName="md:max-w-sm"
                />
            )}
            {data.length === 0 ? (
                <EmptyState
                    icon={ProjectIcon}
                    title="No Projects yet"
                    action={
                        isAdmin && (
                            <EditProjectDialog computeResources={computeResources}>
                                <Button variant="secondary">
                                    <IconPlus /> Create Project
                                </Button>
                            </EditProjectDialog>
                        )
                    }
                />
            ) : (
                <ProjectRows
                    projects={filteredProjects}
                    menu={projectMenu}
                    canDelete={isAdmin}
                    onDeleteWithoutBackup={(project) => setProjectToDelete({ project, withoutLastBackup: true })}
                />
            )}
            {isAdmin && searchParams.get("new") === "project" && (
                <EditProjectDialog
                    computeResources={computeResources}
                    open
                    onOpenChange={(dialogOpen) => {
                        if (!dialogOpen) closeNewProject();
                    }}
                />
            )}
            {projectToEdit && (
                <EditProjectDialog
                    key={projectToEdit.id}
                    existingItem={projectToEdit}
                    computeResources={computeResources}
                    open
                    onOpenChange={(dialogOpen) => {
                        if (!dialogOpen) setProjectToEdit(undefined);
                    }}
                />
            )}
            {projectToDelete && (
                <DeleteProjectDialog
                    key={projectToDelete.project.id}
                    {...projectToDelete}
                    onClose={() => setProjectToDelete(undefined)}
                />
            )}
        </>
    );
}

/** Says so when a Project this page watched being deleted is gone, since its row leaves without a word. */
function useDeletedToasts(data: ProjectSummaryModel[]) {
    const deleting = useRef(new Map<string, string>());
    useEffect(() => {
        const present = new Set(data.map(({ id }) => id));
        for (const [id, name] of deleting.current) if (!present.has(id)) toast.success(`${name} deleted`);
        deleting.current = new Map(data.filter(({ deletion }) => deletion).map(({ id, name }) => [id, name]));
    }, [data]);
}

function ProjectMenu({
    project,
    onEdit,
    onDelete,
}: {
    project: ProjectSummaryModel;
    onEdit: () => void;
    onDelete: () => void;
}) {
    return (
        <DropdownMenu>
            <DropdownMenuTrigger asChild>
                <Button variant="ghost" size="icon" aria-label={`Open ${project.name} menu`}>
                    <MoreHorizontal />
                </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
                <DropdownMenuItem onClick={onEdit}>
                    <Edit2 /> Rename Project
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem tone="destructive" onClick={onDelete}>
                    <Trash /> Delete Project
                </DropdownMenuItem>
            </DropdownMenuContent>
        </DropdownMenu>
    );
}

type DeleteWithoutBackup = (project: ProjectSummaryModel) => void;

function ProjectRows({
    projects,
    menu,
    canDelete,
    onDeleteWithoutBackup,
}: {
    projects: ProjectSummaryModel[];
    menu: (project: ProjectSummaryModel) => React.ReactNode;
    canDelete: boolean;
    onDeleteWithoutBackup: DeleteWithoutBackup;
}) {
    const paged = usePagedItems(projects);
    if (projects.length === 0) return <EmptyState size="sm" title="No Projects match your search" />;
    return (
        <div>
            <ListRowGroup aria-label="Projects">
                {paged.items.map((project) => (
                    <ProjectRow
                        key={project.id}
                        project={project}
                        menu={menu(project)}
                        onDeleteWithoutBackup={canDelete ? () => onDeleteWithoutBackup(project) : undefined}
                    />
                ))}
            </ListRowGroup>
            {paged.pager}
        </div>
    );
}

/** Name and size on the left, live state in the middle, like the Overview's Projects. */
function ProjectRow({
    project,
    menu,
    onDeleteWithoutBackup,
}: {
    project: ProjectSummaryModel;
    menu: React.ReactNode;
    /** Only for admins, who may delete the Project. */
    onDeleteWithoutBackup?: () => void;
}) {
    const appCount = useProjectAppCount(project.id, project.apps.length);
    const environmentCount = project.environments.length;
    // A Project being deleted does not open: its Apps are going away.
    const deleting = Boolean(project.deletionRequestedAt);
    return (
        <ListRow
            density="comfortable"
            interactive={!deleting}
            className="relative flex-wrap gap-x-4 gap-y-2 md:flex-nowrap md:gap-6"
        >
            <ProjectMonogram name={project.name} />
            <div className="min-w-0 flex-1 md:w-60 md:flex-none">
                {deleting ? (
                    <p className="truncate text-heading-14" title={project.name}>
                        {project.name}
                    </p>
                ) : (
                    <Link
                        href={projectPath(project.id)}
                        aria-label={`Open ${project.name}`}
                        title={project.name}
                        className={cn("block truncate text-heading-14 outline-none", LIST_ROW_LINK)}
                    >
                        {project.name}
                    </Link>
                )}
                <p className="truncate text-copy-13 tabular-nums text-muted-foreground">
                    {appCount} {appCount === 1 ? "App" : "Apps"} · {environmentCount}{" "}
                    {environmentCount === 1 ? "Environment" : "Environments"}
                </p>
            </div>
            {menu && <div className="relative z-raised shrink-0 md:order-last md:ml-auto">{menu}</div>}
            <div className="w-full min-w-0 md:w-auto md:max-w-sm md:flex-1">
                {project.deletion ? (
                    <ProjectDeletionStatus deletion={project.deletion} onDeleteWithoutBackup={onDeleteWithoutBackup} />
                ) : (
                    <ProjectStatusIndicator projectId={project.id} appCount={appCount} />
                )}
            </div>
        </ListRow>
    );
}

/**
 * A Project being deleted says so instead of its Apps' health: how many of its Apps are gone, over a bar
 * like the one for its running Apps, and why the deletion is stuck when it is. When an App's last Backup
 * failed, an admin may go on without it.
 */
function ProjectDeletionStatus({
    deletion: { total, deleted, error, stopped, lastBackupFailed },
    onDeleteWithoutBackup,
}: {
    deletion: ProjectDeletionModel;
    onDeleteWithoutBackup?: () => void;
}) {
    return (
        <div className="space-y-2">
            <p
                className={cn(
                    "flex items-center gap-2 text-copy-13",
                    stopped ? "text-danger" : "text-muted-foreground",
                )}
            >
                <DeletingIcon moving={!stopped} className="size-4" />
                {stopped ? "Deletion stopped" : "Deleting"}
                {total > 0 && ` · ${deleted} of ${total} ${total === 1 ? "App" : "Apps"} deleted`}
            </p>
            {total > 0 && <MultiStateProgress segments={[{ value: (deleted / total) * 100, tone: "neutral" }]} />}
            {error && (
                <p className="wrap-anywhere text-copy-13 text-danger">
                    {error}
                    {stopped && " Delete the Project again to retry."}
                </p>
            )}
            {lastBackupFailed && onDeleteWithoutBackup && (
                <Button type="button" variant="outline" size="sm" onClick={onDeleteWithoutBackup}>
                    Delete without a last Backup
                </Button>
            )}
        </div>
    );
}

/** A Project's first letter on a quiet tile, so rows are told apart by more than their titles. */
function ProjectMonogram({ name }: { name: string }) {
    return (
        <span
            aria-hidden="true"
            className="flex size-8 items-center justify-center rounded-lg border bg-surface-active text-heading-14 text-foreground"
        >
            {Array.from(name.trim())[0]?.toUpperCase() ?? "P"}
        </span>
    );
}

/** An Environment that blocks the deletion while protected, with the one action that changes it. */
function ProtectedEnvironmentRow({
    name,
    locked,
    pending,
    onChange,
}: {
    name: string;
    locked: boolean;
    pending: boolean;
    onChange: (locked: boolean) => void;
}) {
    return (
        <li className="flex items-center justify-between gap-4 px-4 py-3">
            <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                <span className="wrap-anywhere text-label-14">{name}</span>
                {locked ? (
                    <StatusBadge tone="warning" icon={<LockIcon />}>
                        Deletion protection on
                    </StatusBadge>
                ) : (
                    <StatusBadge icon={<UnlockedIcon />}>Deletion protection off</StatusBadge>
                )}
            </span>
            <Button
                type="button"
                variant={locked ? "outline" : "ghost"}
                size="sm"
                className="shrink-0"
                disabled={pending}
                onClick={() => onChange(!locked)}
            >
                {locked ? "Turn off" : "Turn on"}
            </Button>
        </li>
    );
}

/** Each Environment's deletion protection as the dialog last set it, and the switch that changes one. */
function useProtectionToggle(project: ProjectSummaryModel, setPending: (pending: boolean) => void) {
    const [protection, setProtection] = useState(
        () => new Map(project.environments.map((environment) => [environment.id, environment.protected])),
    );
    const protect = useApiMutation(appContracts.setEnvironmentProtection, { problems: "caller" });
    // Disabling the switch waits for a render; a second click in that gap would flip it back.
    const toggling = useRef(false);
    const toggleProtection = async (environmentId: string, value: boolean) => {
        if (toggling.current) return;
        toggling.current = true;
        setPending(true);
        try {
            const result = await Toast.fromMutation(
                () => protect.mutateAsync({ params: { environmentId }, body: { protected: value } }),
                value ? "Deletion protection on" : "Deletion protection off",
            );
            if (result) setProtection((current) => new Map(current).set(environmentId, value));
        } finally {
            toggling.current = false;
            setPending(false);
        }
    };
    return { protection, toggleProtection };
}

/** The Environments that were protected when the dialog opened, each with what it is now and the switch. */
function ProtectedEnvironmentList({
    environments,
    protection,
    pending,
    onChange,
}: {
    environments: ProjectSummaryModel["environments"];
    protection: Map<string, boolean>;
    pending: boolean;
    onChange: (environmentId: string, locked: boolean) => void;
}) {
    if (environments.length === 0) return null;
    const blocked = environments.some((environment) => protection.get(environment.id));
    return (
        <div className="space-y-2">
            {blocked && (
                <p className="text-copy-13 text-muted-foreground">
                    Turn off deletion protection to delete this Project.
                </p>
            )}
            <ul aria-label="Protected Environments" className="divide-y rounded-lg border">
                {environments.map((environment) => (
                    <ProtectedEnvironmentRow
                        key={environment.id}
                        name={environment.name}
                        locked={protection.get(environment.id) ?? false}
                        pending={pending}
                        onChange={(value) => onChange(environment.id, value)}
                    />
                ))}
            </ul>
        </div>
    );
}

/** Whether deleting it loses something that ran: an App deployed successfully in one of its Environments. */
function holdsData(project: ProjectSummaryModel) {
    return project.apps.length > 0 && project.environments.some((environment) => environment.deployedAt !== null);
}

/** What deleting it removes, in the dialog's own words. */
function deletionDescription(project: ProjectSummaryModel, withoutLastBackup: boolean) {
    if (withoutLastBackup)
        return "Its Apps go without the last Backup that failed. Whatever they stored since their latest Backup is gone for good. This can't be undone.";
    if (holdsData(project)) return "Deletes all its Apps and their data. This can't be undone.";
    return "Nothing has deployed in it yet, so no data is lost.";
}

/**
 * Deleting a Project is blocked by any protected Environment. The dialog lists those Environments with
 * what they are now and one button to change it, so the block can be lifted here instead of on another
 * page. The name is asked for only once nothing blocks, and only when the Project holds data: an empty
 * one is deleted with a plain confirm.
 */
function DeleteProjectDialog({
    project,
    withoutLastBackup,
    onClose,
}: {
    project: ProjectSummaryModel;
    /** Deletes the Apps without the last Backup an App's failed one stopped them at. */
    withoutLastBackup: boolean;
    onClose: () => void;
}) {
    // A deletion without a last Backup is only offered for Apps that hold data.
    const askName = withoutLastBackup || holdsData(project);
    const [typedName, setConfirmationName] = useState("");
    const confirmationName = askName ? typedName : project.name;
    const [pending, setPending] = useState(false);
    const [failure, setFailure] = useState<string>();
    const { protection, toggleProtection } = useProtectionToggle(project, setPending);
    const protectedEnvironments = project.environments.filter((environment) => protection.get(environment.id));
    const everProtected = project.environments.filter((environment) => environment.protected);
    const deletion = useApiMutation(appContracts.deleteProject, { problems: "caller" });

    const remove = async (event: React.FormEvent) => {
        event.preventDefault();
        setPending(true);
        setFailure(undefined);
        try {
            await deletion.mutateAsync({
                params: { projectId: project.id },
                query: { confirmationName, withoutLastBackup: withoutLastBackup ? "true" : "false" },
            });
            toast.success("Deletion started");
            onClose();
        } catch (error) {
            const { summary } = presentFailure(error);
            toast.error(summary);
            setFailure(summary);
        } finally {
            setPending(false);
        }
    };

    return (
        <Dialog open onOpenChange={(open) => !open && onClose()}>
            <DialogContent>
                <DialogHeader>
                    <DialogTitle>
                        {`Delete ${project.name}${withoutLastBackup ? " without a last Backup" : ""}?`}
                    </DialogTitle>
                    <DialogDescription>{deletionDescription(project, withoutLastBackup)}</DialogDescription>
                </DialogHeader>
                <form onSubmit={Actions.handler(remove)} className="contents">
                    {(everProtected.length > 0 || askName || failure) && (
                        <DialogBody className="space-y-6">
                            <ProtectedEnvironmentList
                                environments={everProtected}
                                protection={protection}
                                pending={pending}
                                onChange={(id, value) => void toggleProtection(id, value)}
                            />
                            {askName && (
                                <ConfirmByName
                                    id="project-confirmation"
                                    name={project.name}
                                    value={typedName}
                                    onChange={setConfirmationName}
                                    disabled={protectedEnvironments.length > 0}
                                />
                            )}
                            {failure && (
                                <p role="alert" className="wrap-anywhere text-copy-13 text-danger">
                                    {failure}
                                </p>
                            )}
                        </DialogBody>
                    )}
                    <DialogFooter>
                        <Button type="button" variant="outline" onClick={onClose}>
                            Cancel
                        </Button>
                        <Button
                            type="submit"
                            variant="destructive"
                            disabled={pending || protectedEnvironments.length > 0 || confirmationName !== project.name}
                        >
                            {withoutLastBackup ? "Delete without a last Backup" : "Delete Project"}
                        </Button>
                    </DialogFooter>
                </form>
            </DialogContent>
        </Dialog>
    );
}
