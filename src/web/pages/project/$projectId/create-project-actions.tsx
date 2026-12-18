import {
    IconArrowLeft as ArrowLeft,
    IconChevronRight as ChevronRight,
    IconPuzzleFilled as Connect,
    IconDatabaseFilled as Database,
    IconPackageFilled as Docker,
    IconExternalLinkFilled as External,
    IconFileCodeFilled as FileCode,
    IconFileUploadFilled as FileImport,
    IconBrandGithubFilled as GitHub,
    IconLockFilled as Lock,
    IconCirclePlusFilled as Plus,
    IconSearchFilled as Search,
    IconTemplateFilled as Stack,
    IconBoxMultipleFilled as Terminal,
} from "@tabler/icons-react";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { type ComponentType, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import type { ApiClient, InputOf } from "@/shared/api/client";
import { appContracts } from "@/shared/contracts/app";
import { projectsKey } from "@/shared/contracts/app/projects";
import { formatCount, formatPercent } from "@/shared/format/number";
import type { TemplateOption } from "@/shared/model/app-template.model";
import type { ComputeOptionModel } from "@/shared/model/compute-management.model";
import type { GitHubInstallationViewModel, GitHubRepositoryViewModel } from "@/shared/model/github-app.model";
import { appPath, environmentPath, stackPath } from "@/shared/utils/dashboard-paths.utils";
import { looksLikeImageReference } from "@/shared/utils/image-reference.utils";
import { ChoiceSelect } from "@/web/components/custom/choice-select";
import { Button } from "@/web/components/ui/button";
import {
    Command,
    CommandEmpty,
    CommandGroup,
    CommandInput,
    CommandItem,
    CommandList,
} from "@/web/components/ui/command";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/web/components/ui/dialog";
import { Loader } from "@/web/components/ui/loader";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/web/components/ui/tooltip";
import { useApiContext } from "@/web/lib/api/api-provider";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { useApiMutation } from "@/web/lib/api/use-api";
import { Actions } from "@/web/lib/utils/actions.utils";
import { resolveTemplateIconSource } from "@/web/lib/utils/app-icon.utils";
import { installationSettingsUrl } from "@/web/lib/utils/github-installation.utils";
import { Toast } from "@/web/lib/utils/toast.utils";
import { cn } from "@/web/lib/utils/utils";
import { type ConnectRegistry, ContainerImagePage, useConnectRegistry } from "./container-image-page";
import { LoadingRow } from "./menu-rows";
import { type NewMenuPage, useNewMenuLink, useRegisterNewMenu } from "./new-menu";
import { branchBusyKey, pressVariablesFirst, type QuickNext } from "./quick-actions.utils";
import { type AddFromBranch, type PickedRepository, RepositoryBranchPage } from "./repository-branch-page";
import { templateDetail } from "./template-detail.utils";

type Page = "root" | "github" | "database" | "file" | "image" | "repository";

const PAGE_TITLES: Record<Exclude<Page, "root">, { title: string; placeholder: string }> = {
    github: { title: "GitHub Repository", placeholder: "Search repositories…" },
    database: { title: "Database", placeholder: "Search databases…" },
    file: { title: "fastploy.yaml", placeholder: "Search repositories…" },
    image: { title: "Container Image", placeholder: "Image name, like nginx:alpine or ghcr.io/acme/web:1.2" },
    repository: { title: "Branch", placeholder: "Search branches…" },
};

type RepositoryGroup = { installation: GitHubInstallationViewModel; repositories: GitHubRepositoryViewModel[] };
type Repositories = { loading: boolean; groups: RepositoryGroup[]; failed: boolean };
type QuickSource = InputOf<typeof appContracts.createAppFromQuickSource>["body"]["source"];
type QuickCreate = (key: string, input: object, label: string, next?: QuickNext, projectName?: string) => Promise<void>;
type PickRepository = (installation: GitHubInstallationViewModel, repository: GitHubRepositoryViewModel) => void;
/** Where a pick that opens its own step came from, so going back returns there with that search. */
type Origin = { from: Page; search: string };
/** The Environment an App is added to. */
type Place = { projectId: string; environmentId: string };
/** Where a link opens the menu: a page other than the Compose import, which starts at once, and a search typed on it. */
export type MenuStart = { page?: Exclude<NewMenuPage, "compose">; search?: string };
/** Where the menu adds Apps: an Environment of a Project, or a Project it creates on one of these Computes. */
export type MenuTarget = (Place & { environmentName?: string }) | { computes: ComputeOptionModel[] };

/** A new Project is named after its first App, like "web" for ghcr.io/acme/web:1.2. */
const NEW_PROJECT_NAME = "New Project";

/** The App's tab a pick opens: its Deployments when it deploys now, its Variables when they come first. */
const NEXT_TAB: Record<QuickNext, string> = { deploy: "deployments", variables: "variables" };

const NO_INSTALLATIONS: GitHubInstallationViewModel[] = [];
const NO_COMPUTES: ComputeOptionModel[] = [];
const LOADING_REPOSITORIES: Repositories = { loading: true, groups: [], failed: false };
const NO_REPOSITORIES: Repositories = { loading: false, groups: [], failed: false };
const FIRST_PAGE: MenuStart = {};

/** Whether typed text is a repository's address rather than a search. */
const looksLikeRepositoryUrl = (text: string) => /^(?:https?:\/\/|ssh:\/\/|git@)\S+$/.test(text);

const openOnGitHub = (url: string) => window.open(url, "_blank", "noopener");

/**
 * Installs the GitHub App in a new tab, so the menu stays open here and lists the repositories once the person
 * comes back. The tab opens before the install address is known: a tab opened after a wait is blocked as a popup.
 */
async function installGitHubApp(client: ApiClient) {
    const tab = window.open("", "_blank");
    try {
        const { url } = await client.call(appContracts.getGitHubInstallUrl, {});
        if (tab) tab.location.href = url;
        else window.location.assign(url);
    } catch (error) {
        tab?.close();
        toast.error(presentFailure(error).summary);
    }
}

/**
 * The repositories of every active installation, loaded when the menu first opens so one search finds them. They
 * load again when the person returns from GitHub, where they may have installed the App or given it access.
 */
function useGitHubRepositories(
    open: boolean,
    installations: GitHubInstallationViewModel[],
    projectId: string | undefined,
) {
    const { client } = useApiContext();
    const queryClient = useQueryClient();
    const [loaded, setLoaded] = useState<Repositories & { for: GitHubInstallationViewModel[] }>();
    const reload = useCallback(() => setLoaded(undefined), []);
    const loading = open && installations.length > 0 && loaded?.for !== installations;
    useEffect(() => {
        if (!loading) return;
        let live = true;
        void Promise.all(
            installations.map(async (installation) => ({
                installation,
                repositories:
                    (await Actions.reported(
                        client.call(appContracts.listGitHubRepositories, {
                            query: { installationId: installation.id, projectId },
                        }),
                    ).catch(() => undefined)) ?? [],
            })),
        ).then((groups) => {
            if (live)
                setLoaded({
                    for: installations,
                    loading: false,
                    groups,
                    failed: groups.every(({ repositories }) => repositories.length === 0),
                });
        });
        return () => {
            live = false;
        };
    }, [client, loading, installations, projectId]);
    useEffect(() => {
        if (!open) return;
        // The canvas reads its GitHub installations again too: one may have been added meanwhile.
        const returned = () => {
            void queryClient.invalidateQueries({ queryKey: projectsKey() });
            reload();
        };
        window.addEventListener("focus", returned);
        return () => window.removeEventListener("focus", returned);
    }, [open, queryClient, reload]);
    if (loading) return LOADING_REPOSITORIES;
    return loaded ?? NO_REPOSITORIES;
}

/**
 * How the menu opens without its trigger: while `opened`, at `start`, what dismissing it tells, and the link that opened
 * it, to drop however it closes.
 */
type Opening = { opened: boolean; start: MenuStart; onClose?: () => void; forget?: () => void };

/**
 * On the canvas, a link such as `?new=file` opens the menu itself, so it opens whenever the dock draws it; elsewhere,
 * the page opens it.
 */
function useOpening(asked: Opening): Opening {
    const link = useNewMenuLink();
    return link ? { opened: true, start: link, onClose: link.forget, forget: link.forget } : asked;
}

/**
 * Whether the menu is open, the page it shows, that page's search and the repository whose branches it lists. A link
 * opens it at its start, also on a page where it was already mounted.
 */
function useMenuPages(asked: Opening) {
    const { opened, start, onClose, forget } = useOpening(asked);
    const [open, setOpen] = useState(false);
    const [page, setPage] = useState<Page>("root");
    const [search, setSearch] = useState("");
    const [picked, setPicked] = useState<PickedRepository & Origin>();
    // Adjusted during render, no effect needed.
    const [linked, setLinked] = useState(false);
    if (opened !== linked) {
        setLinked(opened);
        if (opened) {
            setPage(start.page ?? "root");
            setSearch(start.search ?? "");
        }
    }
    const go = (next: Page, keepSearch = "") => {
        setPage(next);
        setSearch(keepSearch);
    };
    return {
        open: open || opened,
        page,
        search,
        setSearch,
        go,
        // A repository's branches go back to where it was picked, with that search.
        back: () => (page === "repository" && picked ? go(picked.from, picked.search) : go("root")),
        // Adding something leaves for what was added; only dismissing the menu tells the page.
        close: () => {
            setOpen(false);
            forget?.();
        },
        dismiss: () => {
            setOpen(false);
            onClose?.();
        },
        picked,
        pickRepository: ((installation, repository) => {
            setPicked({ installation, repository, from: page, search });
            go("repository");
        }) satisfies PickRepository,
        // Reset on open rather than on close, so the closing animation finishes on the page it started from.
        show: (start: Page = "root") => {
            go(start);
            setOpen(true);
        },
    };
}

/**
 * The Environment Apps are added to: the menu's own, or the Production Environment of a Project it creates for the
 * first App. A Project created for an App that could not be added is removed again, so a failure leaves nothing
 * behind and trying again starts afresh. Each Compute is offered while the Organization has several; with one, the
 * Project runs there.
 */
function usePlace(target: MenuTarget) {
    const fixed =
        "projectId" in target ? { projectId: target.projectId, environmentId: target.environmentId } : undefined;
    const computes = "computes" in target ? target.computes : NO_COMPUTES;
    const [made, setMade] = useState<Place>();
    // Two quick picks share one Project rather than each creating their own.
    const creating = useRef<Promise<Place | undefined>>(undefined);
    const [computeId, setComputeId] = useState(computes[0]?.id);
    const createProject = useApiMutation(appContracts.createProject, { problems: "caller" });
    const discardProject = useApiMutation(appContracts.discardNewProject, { problems: "caller" });
    const place = fixed ?? made;
    const placeFor = (name: string): Promise<Place | undefined> => {
        if (place) return Promise.resolve(place);
        creating.current ??= Toast.fromMutation(
            () => createProject.mutateAsync({ body: { name, computeId: computes.length > 1 ? computeId : undefined } }),
            ({ name: projectName }) => `Project ${projectName} created`,
        )
            .then((created) => {
                if (!created) return undefined;
                const next = { projectId: created.id, environmentId: created.environmentId };
                setMade(next);
                return next;
            })
            .finally(() => {
                creating.current = undefined;
            });
        return creating.current;
    };
    /** After a failed add: removes the Project made for it, which keeps it when something was added after all. */
    const undo = async (failed: Place) => {
        if (fixed) return;
        const removed = await discardProject
            .mutateAsync({ body: { projectId: failed.projectId } })
            .then(() => true)
            .catch(() => false);
        if (removed) setMade(undefined);
    };
    return { projectId: place?.projectId, placeFor, undo, computes: made ? [] : computes, computeId, setComputeId };
}

/**
 * Adds one thing at a time to the Environment, made for a Project named `projectName` when the menu has none yet,
 * then opens the address `add` answers with. A Project made for an add that failed is removed again.
 */
function useRun(
    placeFor: (name: string) => Promise<Place | undefined>,
    undo: (failed: Place) => Promise<void>,
    close: () => void,
) {
    const navigate = useNavigate();
    const [busy, setBusy] = useState<string>();
    const run = async (
        key: string,
        projectName: string,
        add: (place: Place) => Promise<string | undefined>,
        open: (href: string) => unknown = (href) => navigate({ href, resetScroll: false }),
    ) => {
        if (busy) return;
        setBusy(key);
        try {
            const place = await placeFor(projectName);
            if (!place) return;
            const href = await add(place);
            if (!href) return await undo(place);
            close();
            await open(href);
        } finally {
            setBusy(undefined);
        }
    };
    return { busy, run };
}

type Run = ReturnType<typeof useRun>["run"];

/** Each way the menu adds something, through `run`: Apps by source, databases, a fastploy.yaml and a Compose import. */
function useAdders(run: Run, target: MenuTarget, picked?: PickedRepository) {
    const quickSource = useApiMutation(appContracts.createAppFromQuickSource, { problems: "caller" });
    const fromTemplate = useApiMutation(appContracts.createAppsFromTemplate, { problems: "caller" });
    const linkFileStack = useApiMutation(appContracts.linkFileStack, { problems: "caller" });

    const quickCreate: QuickCreate = (key, input, label, next, projectName = label) =>
        run(key, projectName, async (place) => {
            const created = await Toast.fromMutation(
                () =>
                    quickSource.mutateAsync({
                        params: { projectId: place.projectId },
                        body: {
                            environmentId: place.environmentId,
                            source: { ...input, deploy: next === "deploy" } as QuickSource,
                        },
                    }),
                ({ message }) => message,
                `Adding ${label}…`,
            );
            return created && appPath({ ...place, appId: created.appId, tab: next && NEXT_TAB[next] });
        });

    // A database needs nothing more before it first runs, so it deploys as it is added.
    const addDatabase = (template: TemplateOption) =>
        run(`template:${template.name}`, template.name, async (place) => {
            const created = await Toast.fromMutation(
                () =>
                    fromTemplate.mutateAsync({
                        params: { projectId: place.projectId },
                        body: { environmentId: place.environmentId, templateName: template.name, deploy: true },
                    }),
                ({ message }) => message,
                `Adding ${template.name}…`,
            );
            const appId = created?.appIds[0];
            return appId && appPath({ ...place, appId, tab: NEXT_TAB.deploy });
        });

    const addFromBranch: AddFromBranch = (branch, rootDirectory, next) => {
        if (!picked) return;
        const { installation, repository } = picked;
        void quickCreate(
            branchBusyKey(repository, branch),
            {
                kind: "github",
                githubAppInstallationId: installation.id,
                githubRepositoryId: repository.id,
                gitBranch: branch,
                rootDirectory,
            },
            repository.name,
            next,
        );
    };

    const linkFile: PickRepository = (installation, repository) =>
        void run(`file:${repository.id}`, repository.name, async (place) => {
            const linked = await Toast.fromMutation(
                () =>
                    linkFileStack.mutateAsync({
                        params: { projectId: place.projectId },
                        body: {
                            environmentId: place.environmentId,
                            githubAppInstallationId: installation.id,
                            githubRepositoryId: repository.id,
                            githubRepositoryOwner: repository.owner,
                            githubRepositoryName: repository.name,
                            gitBranch: repository.defaultBranch,
                        },
                    }),
                `Linked ${repository.name}/fastploy.yaml`,
                "Reading fastploy.yaml…",
            );
            return linked && stackPath({ ...place, stackId: linked.stackId, tab: "plan" });
        });

    const importCompose = () => run("compose", NEW_PROJECT_NAME, ...composeImport(target));

    return { quickCreate, addDatabase, addFromBranch, linkFile, importCompose };
}

/**
 * The tip over the menu's button. It wraps the button alone: React passes a focus or pointer event in the menu's
 * dialog up to its parents, so a tip around the whole menu would open over the dialog and take its Escape.
 */
function TriggerTip({ tip, children }: { tip?: ReactNode; children: ReactNode }) {
    if (!tip) return children;
    return (
        <Tooltip>
            <TooltipTrigger asChild>{children}</TooltipTrigger>
            <TooltipContent side="top" className="flex items-center gap-2">
                {tip}
            </TooltipContent>
        </Tooltip>
    );
}

/**
 * The one entry point for adding anything to an Environment, or to a new Project: a command menu whose first page
 * lists every source, and whose search also finds every database and the repositories the GitHub App reaches. A
 * repository asks for its branch, set to its default; a database is added at once with its recommended version and
 * size, which its settings change later. Then the App is created and opens; without a Project, its Project is
 * created first, named after it.
 */
export default function CreateProjectActions({
    target,
    githubInstallations = NO_INSTALLATIONS,
    templates,
    canConnectGitHub = false,
    trigger = { label: "New" },
    opened = false,
    start = FIRST_PAGE,
    onOpen,
    onClose,
    options,
}: {
    target: MenuTarget;
    githubInstallations?: GitHubInstallationViewModel[];
    /** Every template, passed from the server as options so the template module never reaches the browser. */
    templates: TemplateOption[];
    /** Admins install the GitHub App; others ask one. */
    canConnectGitHub?: boolean;
    /** The button that opens the menu, with a tip over it on hover or focus. */
    trigger?: { label: string; variant?: "default" | "secondary"; tip?: ReactNode };
    /** Open without the trigger, as a link to it does. */
    opened?: boolean;
    /** Where `opened` opens the menu; its first page with an empty search otherwise. */
    start?: MenuStart;
    onOpen?: () => void;
    onClose?: () => void;
    /** How the installations and templates, read once the menu opens, are coming along. */
    options?: MenuOptions;
}) {
    const { open, page, search, setSearch, go, back, close, dismiss, show, picked, pickRepository } = useMenuPages({
        opened,
        start,
        onClose,
    });
    const { projectId, placeFor, undo, computes, computeId, setComputeId } = usePlace(target);
    const { busy, run } = useRun(placeFor, undo, close);
    const registry = useConnectRegistry();
    const installations = useMemo(
        () => githubInstallations.filter(({ suspendedAt, removedAt }) => !suspendedAt && !removedAt),
        [githubInstallations],
    );
    const repositories = useGitHubRepositories(open, installations, projectId);

    const { quickCreate, addDatabase, addFromBranch, linkFile, importCompose } = useAdders(run, target, picked);
    useOpenFromCanvas(show, importCompose, onOpen);

    const onRoot = page === "root";
    const title = menuTitle(target);

    return (
        <>
            <TriggerTip tip={trigger.tip}>
                <Button
                    variant={trigger.variant}
                    onClick={() => {
                        onOpen?.();
                        show();
                    }}
                >
                    <Plus /> {trigger.label}
                </Button>
            </TriggerTip>
            <Dialog open={open} onOpenChange={(next) => (next ? show() : dismiss())}>
                <DialogContent
                    size="md"
                    className="top-[14vh] translate-y-0 overflow-hidden"
                    onEscapeKeyDown={(event) => {
                        if (onRoot) return;
                        event.preventDefault();
                        back();
                    }}
                >
                    <DialogTitle className="sr-only">{title}</DialogTitle>
                    <DialogDescription className="sr-only">
                        Search sources, databases and repositories. Apps open on the canvas as soon as they are added.
                    </DialogDescription>
                    {computes.length > 1 && (
                        <RunsOn computes={computes} computeId={computeId} setComputeId={setComputeId} />
                    )}
                    <MenuOptionsStatus options={options} />
                    <MenuCommand
                        key={page}
                        page={page}
                        search={search}
                        setSearch={setSearch}
                        back={back}
                        emptyMessage={showsEmptyMessage(page, repositories)}
                    >
                        <PageRows
                            projectId={projectId}
                            picked={picked}
                            addFromBranch={addFromBranch}
                            page={page}
                            search={search}
                            busy={busy}
                            templates={templates}
                            installations={installations}
                            repositories={repositories}
                            canConnectGitHub={canConnectGitHub}
                            go={go}
                            importCompose={() => void importCompose()}
                            quickCreate={quickCreate}
                            addDatabase={(template) => void addDatabase(template)}
                            pickRepository={pickRepository}
                            linkFile={linkFile}
                            setSearch={setSearch}
                            connectRegistry={registry.connect}
                        />
                    </MenuCommand>
                    {registry.dialog}
                </DialogContent>
            </Dialog>
        </>
    );
}

type MenuOptions = { loading: boolean; failure?: string };

/** The menu's name for assistive technology: what it adds to, an Environment or a new Project. */
const menuTitle = (target: MenuTarget) =>
    "environmentId" in target ? `Add to ${target.environmentName ?? "this Environment"}` : "New Project";

/** The canvas opens the menu from its dock, its empty state and the N key, at the page they name. */
function useOpenFromCanvas(show: (start?: Page) => void, importCompose: () => Promise<unknown>, onOpen?: () => void) {
    useRegisterNewMenu((start) => {
        onOpen?.();
        if (start === "compose") void importCompose();
        else show(start);
    });
}

/**
 * Where a Compose import opens: the canvas opens it from the query, so on the same canvas the query changes in place,
 * and a new Project's canvas opens with it.
 */
function composeImport(target: MenuTarget) {
    const sameCanvas = "projectId" in target;
    const address = async (place: Place) => {
        const query = new URLSearchParams(sameCanvas ? window.location.search : "");
        query.set("import", "compose");
        return `${environmentPath(place)}?${query}`;
    };
    const inPlace = (href: string) => window.history.pushState(null, "", href);
    return [address, sameCanvas ? inPlace : undefined] as const;
}

/** Whether the installations and templates the menu offers are still loading, or why they could not be read. */
function MenuOptionsStatus({ options }: { options?: MenuOptions }) {
    if (options?.loading) return <LoadingRow label="Loading databases and repositories" />;
    if (!options?.failure) return null;
    return (
        <p role="alert" className="border-b px-4 py-2 text-copy-13 text-danger">
            {options.failure}
        </p>
    );
}

/** The Compute a new Project runs on, asked only while the Organization has more than one. */
function RunsOn({
    computes,
    computeId,
    setComputeId,
}: {
    computes: ComputeOptionModel[];
    computeId?: string;
    setComputeId: (computeId: string) => void;
}) {
    return (
        <div className="flex items-center gap-3 border-b px-4 py-2 text-copy-13 text-muted-foreground">
            <span>Runs on</span>
            <ChoiceSelect
                value={computeId ?? ""}
                onValueChange={setComputeId}
                triggerProps={{ "aria-label": "Runs on", className: "h-7 w-auto" }}
                options={computes.map(({ id, name }) => ({ value: id, label: name }))}
            />
        </div>
    );
}

/** A page of the menu: its way back, its search, its rows and its keys. */
function MenuCommand({
    page,
    search,
    setSearch,
    back,
    emptyMessage,
    children,
}: {
    page: Page;
    search: string;
    setSearch: (search: string) => void;
    back: () => void;
    emptyMessage: boolean;
    children: ReactNode;
}) {
    const pageInfo = page === "root" ? undefined : PAGE_TITLES[page];
    return (
        <Command
            shouldFilter={page !== "image"}
            onKeyDown={pressVariablesFirst}
            className="rounded-none bg-transparent [&_[cmdk-group-heading]]:px-3 [&_[cmdk-group-heading]]:pt-3"
        >
            {pageInfo && (
                <div className="flex items-center gap-2 px-2 pt-2">
                    <Button variant="ghost" size="sm" className="h-7 gap-2 px-2" onClick={back}>
                        <ArrowLeft className="size-4" />
                        {pageInfo.title}
                    </Button>
                </div>
            )}
            {/* Each page mounts its own input; a click on a row would leave the focus on the dialog. */}
            <CommandInput
                autoFocus
                value={search}
                onValueChange={setSearch}
                placeholder={pageInfo?.placeholder ?? "Search databases, repositories…"}
                className="h-12 text-copy-16"
                onKeyDown={(event) => {
                    if (isBackKey(event.key, search, page)) {
                        event.preventDefault();
                        back();
                    }
                }}
            />
            <CommandList className="max-h-[min(440px,60vh)] p-2">
                {emptyMessage && <CommandEmpty>Nothing matches “{search}”.</CommandEmpty>}
                {children}
            </CommandList>
            <MenuKeys page={page} />
        </Command>
    );
}

/** Backspace in an empty search leaves a sub-page. */
const isBackKey = (key: string, search: string, page: Page) => key === "Backspace" && !search && page !== "root";

/** Pages whose rows cmdk filters say so when nothing matches; a repository page only once it has rows. */
function showsEmptyMessage(page: Page, repositories: Repositories) {
    if (page === "github" || page === "file") return repositories.groups.length > 0 && !repositories.failed;
    return page !== "image" && page !== "repository";
}

type PageRowsProps = {
    projectId?: string;
    picked?: PickedRepository;
    addFromBranch: AddFromBranch;
    page: Page;
    search: string;
    busy?: string;
    templates: TemplateOption[];
    installations: GitHubInstallationViewModel[];
    repositories: Repositories;
    canConnectGitHub: boolean;
    go: (page: Page, keepSearch?: string) => void;
    importCompose: () => void;
    quickCreate: QuickCreate;
    addDatabase: (template: TemplateOption) => void;
    pickRepository: PickRepository;
    linkFile: PickRepository;
    setSearch: (search: string) => void;
    connectRegistry: ConnectRegistry;
};

function PageRows({ page, search, busy, quickCreate, setSearch, ...props }: PageRowsProps) {
    const repositoryPage = {
        installations: props.installations,
        repositories: props.repositories,
        canConnectGitHub: props.canConnectGitHub,
        search,
        busy,
        searchEverything: () => props.go("root", search),
    };
    switch (page) {
        case "root":
            return <RootPage search={search} busy={busy} quickCreate={quickCreate} {...props} />;
        case "github":
            return <GitHubPage {...repositoryPage} onPick={props.pickRepository} next />;
        case "database":
            return <TemplateRows templates={props.templates} busy={busy} addDatabase={props.addDatabase} />;
        case "file":
            return <GitHubPage {...repositoryPage} busyPrefix="file" onPick={props.linkFile} />;
        case "image":
            return (
                <ContainerImagePage
                    image={search.trim()}
                    busy={busy}
                    quickCreate={quickCreate}
                    setSearch={setSearch}
                    connectRegistry={props.connectRegistry}
                />
            );
        case "repository":
            return (
                props.picked && (
                    <RepositoryBranchPage
                        projectId={props.projectId}
                        picked={props.picked}
                        busy={busy}
                        add={props.addFromBranch}
                    />
                )
            );
    }
}

/**
 * The ways to add an App, one row each; databases open their own page, so the first page stays short. A search here
 * still finds every database and repository, so "clickhouse" needs no idea where it lives.
 */
function RootPage({
    search,
    busy,
    templates,
    repositories,
    go,
    importCompose,
    quickCreate,
    addDatabase,
    pickRepository,
}: Pick<
    PageRowsProps,
    | "search"
    | "busy"
    | "templates"
    | "repositories"
    | "go"
    | "importCompose"
    | "quickCreate"
    | "addDatabase"
    | "pickRepository"
>) {
    const image = search.trim();
    const addEmptyApp = {
        busy: busy === "empty",
        onSelect: () => void quickCreate("empty", { kind: "empty" }, "App", undefined, NEW_PROJECT_NAME),
    };
    return (
        <>
            {looksLikeRepositoryUrl(image) && (
                <CommandGroup>
                    <MenuRow
                        icon={Terminal}
                        label="Add an empty App"
                        detail="then connect this repository as its source"
                        value={`add-repository:${image}`}
                        keywords={[image]}
                        {...addEmptyApp}
                    />
                </CommandGroup>
            )}
            {looksLikeImageReference(image) && (
                // Its keyword is the whole search, so it matches best and leads the list.
                <CommandGroup>
                    <MenuRow
                        icon={Docker}
                        label={`Add image ${image}`}
                        value={`add-image:${image}`}
                        keywords={[image]}
                        onSelect={() => go("image", image)}
                        next
                    />
                </CommandGroup>
            )}
            <CommandGroup>
                <MenuRow
                    icon={GitHub}
                    label="GitHub Repository"
                    keywords={["git", "code", "repo"]}
                    onSelect={() => go("github")}
                    next
                />
                <MenuRow
                    icon={Database}
                    label="Database"
                    hint={`${templates
                        .slice(0, 3)
                        .map(({ name }) => name)
                        .join(", ")}…`}
                    keywords={["db", "sql", "storage"]}
                    onSelect={() => go("database")}
                    next
                />
                <MenuRow
                    icon={Docker}
                    label="Container Image"
                    keywords={["docker", "image", "registry"]}
                    onSelect={() => go("image")}
                    next
                />
                <MenuRow
                    icon={FileCode}
                    label="fastploy.yaml"
                    hint="Apps defined in your repo"
                    keywords={["infrastructure as code", "iac", "config", "yaml", "file", "stack", "stacks"]}
                    onSelect={() => go("file")}
                    next
                />
                <MenuRow
                    icon={FileImport}
                    label="Import Compose"
                    hint="Each service becomes an App"
                    keywords={["docker compose", "yaml", "stack"]}
                    busy={busy === "compose"}
                    onSelect={importCompose}
                />
                <MenuRow icon={Terminal} label="Empty App" hint="Choose its source later" {...addEmptyApp} />
            </CommandGroup>
            {image && <TemplateRows heading="Databases" templates={templates} busy={busy} addDatabase={addDatabase} />}
            {image && (
                <CommandGroup heading="Repositories">
                    {repositories.groups.flatMap(({ installation, repositories: repos }) =>
                        repos.map((repository) => (
                            <RepositoryRow
                                key={`${installation.id}:${repository.id}`}
                                repository={repository}
                                withOwner
                                next
                                onSelect={() => pickRepository(installation, repository)}
                            />
                        )),
                    )}
                </CommandGroup>
            )}
        </>
    );
}

/** The databases' templates; on their own page the page title names them, so they need no heading there. */
function TemplateRows({
    heading,
    templates,
    busy,
    addDatabase,
}: Pick<PageRowsProps, "templates" | "busy" | "addDatabase"> & { heading?: string }) {
    return (
        <CommandGroup heading={heading}>
            {templates.map((template) => (
                <TemplateRow
                    key={template.name}
                    template={template}
                    busy={busy === `template:${template.name}`}
                    onSelect={() => addDatabase(template)}
                />
            ))}
        </CommandGroup>
    );
}

type RepositoryPageProps = {
    installations: GitHubInstallationViewModel[];
    repositories: Repositories;
    canConnectGitHub: boolean;
    search: string;
    busy?: string;
    /** What `busy` starts with while a pick on this page works; a pick that opens the branches has none. */
    busyPrefix?: string;
    onPick: PickRepository;
    /** Rows lead to the repository's branches; a fastploy.yaml link follows the file at once. */
    next?: boolean;
    searchEverything: () => void;
};

/**
 * The repositories the GitHub App reaches, for creating an App from one or following its fastploy.yaml. It never
 * ends in a dead end: without the App it installs it, and a missing repository is one click from GitHub's access
 * settings.
 */
function GitHubPage({ installations, repositories, busy, busyPrefix, onPick, next, ...props }: RepositoryPageProps) {
    if (installations.length === 0) return <ConnectGitHub canConnectGitHub={props.canConnectGitHub} />;
    if (repositories.loading) return <LoadingRows />;
    return (
        <>
            {repositories.failed && (
                <p className="px-3 pt-6 pb-3 text-center text-copy-14 text-muted-foreground">
                    No repositories shared with Fastploy yet.
                </p>
            )}
            {repositories.groups.map(({ installation, repositories: repos }) => (
                <CommandGroup key={installation.id} heading={installation.accountLogin}>
                    {repos.map((repository) => (
                        <RepositoryRow
                            key={repository.id}
                            value={`${installation.id}:${repository.fullName}`}
                            repository={repository}
                            busy={!!busyPrefix && busy === `${busyPrefix}:${repository.id}`}
                            next={next}
                            onSelect={() => onPick(installation, repository)}
                        />
                    ))}
                </CommandGroup>
            ))}
            <RepositoryAccessRows installations={installations} {...props} />
        </>
    );
}

function ConnectGitHub({ canConnectGitHub }: { canConnectGitHub: boolean }) {
    const { client } = useApiContext();
    if (!canConnectGitHub)
        return (
            <p className="px-3 py-6 text-center text-copy-14 text-muted-foreground">
                GitHub isn't connected yet. Ask an admin to connect it.
            </p>
        );
    return <MenuRow icon={Connect} label="Connect GitHub" onSelect={() => void installGitHubApp(client)} />;
}

/** Always shown below the repositories, whatever the search: the way to a repository that is not listed. */
function RepositoryAccessRows({
    installations,
    canConnectGitHub,
    search,
    searchEverything,
}: Pick<RepositoryPageProps, "installations" | "canConnectGitHub" | "search" | "searchEverything">) {
    const { client } = useApiContext();
    return (
        <CommandGroup forceMount heading="Missing a repository?">
            {installations.map((installation) => (
                <MenuRow
                    key={installation.id}
                    forceMount
                    value={`access:${installation.id}`}
                    icon={External}
                    label={`Add repositories on ${installation.accountLogin}`}
                    onSelect={() => openOnGitHub(installationSettingsUrl(installation))}
                />
            ))}
            {canConnectGitHub && (
                <MenuRow
                    forceMount
                    value="access:install"
                    icon={Connect}
                    label="Connect another GitHub account"
                    onSelect={() => void installGitHubApp(client)}
                />
            )}
            {search.trim() && (
                <MenuRow
                    forceMount
                    value="search:everything"
                    icon={Search}
                    label={`Search everything for “${search.trim()}”`}
                    onSelect={searchEverything}
                />
            )}
        </CommandGroup>
    );
}

/** The menu's keys; on a repository's branches or an image, Enter deploys now and ⌘Enter adds variables first. */
function MenuKeys({ page }: { page: Page }) {
    const quick = page === "repository" || page === "image";
    return (
        <div className="flex items-center gap-4 border-t px-4 py-3 text-label-12 text-muted-foreground">
            <span>
                <Kbd>↑</Kbd>
                <Kbd>↓</Kbd> to move
            </span>
            <span>
                <Kbd>↵</Kbd> {quick ? "to deploy now" : "to choose"}
            </span>
            {quick && (
                <span className="max-md:hidden">
                    <Kbd>⌘↵</Kbd> to add variables first
                </span>
            )}
            <span className="ml-auto">
                <Kbd>esc</Kbd> {page === "root" ? "to close" : "to go back"}
            </span>
        </div>
    );
}

function Kbd({ children }: { children: ReactNode }) {
    return (
        <kbd className="mr-1 inline-flex min-w-5 items-center justify-center rounded-chip border bg-surface-active px-1 font-sans text-label-12 text-foreground">
            {children}
        </kbd>
    );
}

function MenuRow({
    icon: Icon,
    image,
    label,
    detail,
    hint,
    value,
    keywords,
    next,
    mono,
    monoHint,
    busy,
    forceMount,
    onSelect,
}: {
    icon?: ComponentType<{ className?: string }>;
    image?: string;
    label: string;
    detail?: string;
    hint?: string;
    value?: string;
    keywords?: string[];
    next?: boolean;
    mono?: boolean;
    /** The hint is code, such as a branch name. */
    monoHint?: boolean;
    busy?: boolean;
    forceMount?: boolean;
    onSelect: () => void;
}) {
    return (
        <CommandItem
            value={value ?? label}
            keywords={keywords}
            forceMount={forceMount}
            onSelect={onSelect}
            className="group h-11 gap-3 rounded-lg px-3 text-label-14 data-[selected=true]:bg-surface-active"
        >
            <RowIcon icon={Icon} image={image} />
            <RowText label={label} detail={detail} mono={mono} />
            <span className="ml-auto flex shrink-0 items-center gap-2 text-label-12 text-muted-foreground">
                <RowTrailing busy={busy} hint={hint} hintClassName={cn(monoHint && "font-mono")} next={next} />
            </span>
        </CommandItem>
    );
}

/** The detail takes only the room the name leaves, so a short name such as PostgreSQL always shows whole. */
function RowText({ label, detail, mono }: { label: string; detail?: string; mono?: boolean }) {
    return (
        <>
            <span className={cn("min-w-0 truncate text-foreground", mono && "font-mono text-label-13")}>{label}</span>
            {detail && <span className="min-w-0 flex-1 truncate text-copy-13 text-muted-foreground">{detail}</span>}
        </>
    );
}

function RowIcon({ icon: Icon, image }: { icon?: ComponentType<{ className?: string }>; image?: string }) {
    if (image)
        return (
            <span className="flex size-6 shrink-0 items-center justify-center rounded-md bg-brand-mark p-1">
                <img src={image} alt="" width={20} height={20} className="size-5 object-contain" />
            </span>
        );
    return Icon ? <Icon className="text-muted-foreground" /> : null;
}

function RowTrailing({
    busy,
    hint,
    hintClassName,
    next,
}: {
    busy?: boolean;
    hint?: string;
    hintClassName?: string;
    next?: boolean;
}) {
    if (busy) return <Loader />;
    return (
        <>
            {hint && <span className={hintClassName}>{hint}</span>}
            {next && <ChevronRight />}
        </>
    );
}

/** "1.2K deploys · 98% succeed", from the counts the server sends once a template has enough deploys. */
const statsHint = (stats: TemplateOption["stats"]) =>
    stats && `${formatCount(stats.deploys)} deploys · ${formatPercent(stats.successRate * 100)} succeed`;

/** A database, found by its name, what it is for and its versions; it is added as it is picked. */
function TemplateRow({ template, busy, onSelect }: { template: TemplateOption; busy: boolean; onSelect: () => void }) {
    return (
        <MenuRow
            image={resolveTemplateIconSource(template.iconName)}
            icon={Stack}
            label={template.name}
            detail={templateDetail(template)}
            hint={statsHint(template.stats)}
            keywords={[template.description, "database", ...template.versions.map(({ value }) => value)]}
            busy={busy}
            onSelect={onSelect}
        />
    );
}

/** A repository by its name; `withOwner` adds its owner where no group heading or page already names it. */
function RepositoryRow({
    repository,
    value,
    busy,
    withOwner,
    next,
    onSelect,
}: {
    repository: GitHubRepositoryViewModel;
    value?: string;
    busy?: boolean;
    withOwner?: boolean;
    next?: boolean;
    onSelect: () => void;
}) {
    return (
        <MenuRow
            value={value ?? repository.fullName}
            keywords={[repository.fullName]}
            icon={repository.private ? Lock : GitHub}
            label={repository.name}
            detail={withOwner ? repository.owner : undefined}
            hint={repository.defaultBranch}
            monoHint
            busy={busy}
            next={next}
            onSelect={onSelect}
        />
    );
}

function LoadingRows() {
    return (
        <div className="space-y-1 p-1" role="status" aria-label="Loading repositories">
            {["one", "two", "three", "four"].map((row) => (
                <div key={row} className="flex h-11 items-center gap-3 px-2">
                    <span className="size-4 animate-pulse rounded bg-surface-active" />
                    <span className="h-3.5 w-48 animate-pulse rounded bg-surface-active" />
                </div>
            ))}
        </div>
    );
}
