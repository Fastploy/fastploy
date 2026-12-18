import {
    IconAdjustmentsHorizontalFilled,
    IconDotsFilled,
    IconLayoutGridFilled,
    IconLayoutListFilled,
    IconSearchFilled,
    IconTrashFilled,
    IconLockFilled as LockIcon,
} from "@tabler/icons-react";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { appContracts } from "@/shared/contracts/app";
import type { ProjectSummary as ProjectSummaryModel } from "@/shared/contracts/app/projects";
import { ConfirmByName } from "@/web/components/custom/confirm-by-name";
import EmptyState from "@/web/components/custom/empty-state";
import { useLoadMore } from "@/web/components/custom/list-limit";
import { IconLockOpenGlyph, ProductIcon } from "@/web/components/custom/product-icons";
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
import { SegmentedControl, SegmentedControlItem } from "@/web/components/ui/segmented-control";
import { StatusBadge } from "@/web/components/ui/status-badge";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/web/components/ui/tooltip";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { useApiMutation } from "@/web/lib/api/use-api";
import { Actions } from "@/web/lib/utils/actions.utils";
import {
    documentCookies,
    PROJECTS_VIEW_COOKIE,
    type ProjectsView,
    readProjectsView,
    rememberPref,
} from "@/web/lib/utils/browser-prefs.utils";
import { LOAD_MORE_GRID_STEP, LOAD_MORE_STEP } from "@/web/lib/utils/list-limit.utils";
import { Toast } from "@/web/lib/utils/toast.utils";
import { cn } from "@/web/lib/utils/utils";
import { AddServerLink } from "../compute/add-server-link";
import { EditProjectDialog } from "./edit-project-dialog";
import { NewProjectLink } from "./new-project-button";
import { ProjectCard } from "./project-card";
import { matchesSearch, type ProjectApp } from "./projects.utils";

/**
 * Every Project as a card, or as a row in the list view, with a search over the Projects and their Apps' names. The
 * view is remembered in this browser. Admins rename and delete Projects from each card's menu.
 */
export default function ProjectsList({
    data,
    apps,
    isAdmin,
    computes,
}: {
    data: ProjectSummaryModel[];
    /** Each Project's Apps, from their live status once it has loaded. */
    apps: (project: ProjectSummaryModel) => ProjectApp[];
    /** Owners and admins create, rename and delete Projects. */
    isAdmin: boolean;
    /** A Project needs a Compute to run on; without one, the empty list offers to connect it. */
    computes: { id: string; name: string }[];
}) {
    const [projectToDelete, setProjectToDelete] = useState<{
        project: ProjectSummaryModel;
        withoutLastBackup: boolean;
    }>();
    const [projectToEdit, setProjectToEdit] = useState<ProjectSummaryModel>();
    const [search, setSearch] = useState("");
    const [view, setView] = useState<ProjectsView>(() => readProjectsView(documentCookies()));
    const filteredProjects = data.filter((project) => matchesSearch(project.name, apps(project), search));
    useDeletedToasts(data);

    const projectMenu = (item: ProjectSummaryModel) =>
        isAdmin && (
            <ProjectMenu
                project={item}
                onEdit={() => setProjectToEdit(item)}
                onDelete={() => setProjectToDelete({ project: item, withoutLastBackup: false })}
            />
        );

    return (
        <>
            {data.length === 0 ? (
                <NoProjects isAdmin={isAdmin} computes={computes} />
            ) : (
                <>
                    <div className="toolbar">
                        <SearchInput
                            value={search}
                            onChange={(event) => setSearch(event.target.value)}
                            placeholder="Search Projects"
                            aria-label="Search Projects"
                            containerClassName="w-auto flex-1 md:w-70 md:flex-none"
                        />
                        <SegmentedControl
                            aria-label="View"
                            className="view-switch"
                            value={view}
                            onValueChange={(next) => {
                                setView(next as ProjectsView);
                                rememberPref(PROJECTS_VIEW_COOKIE, next);
                            }}
                        >
                            <ViewChoice value="cards" label="Cards" icon={IconLayoutGridFilled} />
                            <ViewChoice value="list" label="List" icon={IconLayoutListFilled} />
                        </SegmentedControl>
                    </div>
                    <ProjectCards
                        // Cards load 24 at a time and rows 25, so Load more starts over with the view.
                        key={view}
                        projects={filteredProjects}
                        apps={apps}
                        view={view}
                        search={search}
                        onClearSearch={() => setSearch("")}
                        menu={projectMenu}
                        canDelete={isAdmin}
                        onDeleteWithoutBackup={(project) => setProjectToDelete({ project, withoutLastBackup: true })}
                    />
                </>
            )}
            {projectToEdit && (
                <EditProjectDialog
                    key={projectToEdit.id}
                    existingItem={projectToEdit}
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

/** One of the view switch's two icons, named for those who cannot see it. */
function ViewChoice({
    value,
    label,
    icon: Icon,
}: {
    value: ProjectsView;
    label: string;
    icon: React.ComponentType<{ className?: string; "aria-hidden"?: boolean }>;
}) {
    return (
        <SegmentedControlItem value={value} aria-label={label} tooltip={label}>
            <Icon aria-hidden className="size-3.75" />
        </SegmentedControlItem>
    );
}

/**
 * No Projects yet, which the line under the title says: with one Compute, the place the first App will run; without
 * any, connecting one first; for people who may not create Projects, who to ask.
 */
function NoProjects({ isAdmin, computes }: { isAdmin: boolean; computes: { name: string }[] }) {
    const [only] = computes.length === 1 ? computes : [];
    if (!isAdmin)
        return (
            <EmptyState
                icon={ProductIcon.projects}
                title="You can't open any Project yet"
                description="Ask an owner or admin for access to a Project."
            />
        );
    if (computes.length === 0)
        return (
            <EmptyState
                icon={ProductIcon.compute}
                title="Connect a Compute first"
                description="A Project's Apps run on the Servers of a Compute."
                action={<AddServerLink />}
            />
        );
    return (
        <div className="empty first-project">
            <FirstProjectArt />
            <p className="empty-title">{only ? `Put your first App on ${only.name}` : "Start your first Project"}</p>
            <p>A Project holds the Apps and databases that ship together.</p>
            <div className="mt-2">
                <NewProjectLink variant="default" />
            </div>
        </div>
    );
}

/** The design's drawing of a first App reaching two others, dashed where nothing runs yet. */
function FirstProjectArt() {
    return (
        <svg className="art" width="120" height="64" viewBox="0 0 120 64" aria-hidden="true">
            <rect x="1" y="18" width="34" height="26" rx="7" fill="none" stroke="currentColor" strokeDasharray="3 3" />
            <rect x="85" y="4" width="34" height="24" rx="7" fill="none" stroke="currentColor" />
            <rect x="85" y="36" width="34" height="24" rx="7" fill="none" stroke="currentColor" />
            <path
                d="M35 31 C60 31 60 16 85 16 M35 31 C60 31 60 48 85 48"
                fill="none"
                stroke="currentColor"
                strokeDasharray="3 3"
            />
        </svg>
    );
}

/** Says so when a Project this page watched being deleted is gone, since its card leaves without a word. */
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
            <Tooltip>
                <TooltipTrigger asChild>
                    <DropdownMenuTrigger asChild>
                        <Button variant="ghost" size="icon-sm" aria-label={`Open ${project.name} menu`}>
                            <IconDotsFilled />
                        </Button>
                    </DropdownMenuTrigger>
                </TooltipTrigger>
                <TooltipContent>More</TooltipContent>
            </Tooltip>
            <DropdownMenuContent align="end">
                <DropdownMenuItem onClick={onEdit}>
                    <IconAdjustmentsHorizontalFilled /> Rename Project
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem tone="destructive" onClick={onDelete}>
                    <IconTrashFilled /> Delete Project
                </DropdownMenuItem>
            </DropdownMenuContent>
        </DropdownMenu>
    );
}

type DeleteWithoutBackup = (project: ProjectSummaryModel) => void;

function ProjectCards({
    projects,
    apps,
    view,
    search,
    onClearSearch,
    menu,
    canDelete,
    onDeleteWithoutBackup,
}: {
    projects: ProjectSummaryModel[];
    apps: (project: ProjectSummaryModel) => ProjectApp[];
    view: ProjectsView;
    search: string;
    onClearSearch: () => void;
    menu: (project: ProjectSummaryModel) => React.ReactNode;
    canDelete: boolean;
    onDeleteWithoutBackup: DeleteWithoutBackup;
}) {
    const paged = useLoadMore(projects, { step: view === "cards" ? LOAD_MORE_GRID_STEP : LOAD_MORE_STEP });
    if (projects.length === 0)
        return (
            <div className="empty">
                <IconSearchFilled className="art size-6" aria-hidden="true" />
                <p className="empty-title">No Project or App matches “{search.trim()}”</p>
                <Button variant="outline" size="sm" onClick={onClearSearch}>
                    Clear search
                </Button>
            </div>
        );
    return (
        <div>
            <ul className={cn("proj-grid", view === "list" && "as-list")} aria-label="Projects">
                {paged.items.map((project) => (
                    <li key={project.id}>
                        <ProjectCard
                            project={project}
                            apps={apps(project)}
                            menu={menu(project)}
                            asRow={view === "list"}
                            onDeleteWithoutBackup={canDelete ? () => onDeleteWithoutBackup(project) : undefined}
                        />
                    </li>
                ))}
            </ul>
            {paged.foot}
        </div>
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
                    <StatusBadge icon={<IconLockOpenGlyph />}>Deletion protection off</StatusBadge>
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

/** What deleting it removes, in the dialog's own words. */
function deletionDescription(project: ProjectSummaryModel, withoutLastBackup: boolean) {
    if (withoutLastBackup)
        return "Its Apps go without the last Backup that failed. Whatever they stored since their latest Backup is gone for good. This can't be undone.";
    if (project.holdsData) return "Deletes all its Apps and their data. This can't be undone.";
    // A Project whose Apps were all deleted deployed once, so it says what is true now: nothing is left to lose.
    if (project.apps.length === 0) return "It has no Apps, so no data is lost.";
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
    const askName = withoutLastBackup || project.holdsData;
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
