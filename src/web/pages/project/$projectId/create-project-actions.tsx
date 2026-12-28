import {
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
import { type ReactNode, useCallback, useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import type { ApiClient } from "@/shared/api/client";
import { appContracts } from "@/shared/contracts/app";
import { projectsKey } from "@/shared/contracts/app/projects";
import { formatCount, formatPercent } from "@/shared/format/number";
import type { TemplateOption } from "@/shared/model/app-template.model";
import type { GitHubInstallationViewModel, GitHubRepositoryViewModel } from "@/shared/model/github-app.model";
import { appPath, environmentPath, stackPath } from "@/shared/utils/dashboard-paths.utils";
import { looksLikeImageReference } from "@/shared/utils/image-reference.utils";
import { Button } from "@/web/components/ui/button";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandList } from "@/web/components/ui/command";
import { Dialog, DialogContent } from "@/web/components/ui/dialog";
import { Skeleton } from "@/web/components/ui/skeleton";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/web/components/ui/tooltip";
import { useApiContext } from "@/web/lib/api/api-provider";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { useApiMutation } from "@/web/lib/api/use-api";
import { Actions } from "@/web/lib/utils/actions.utils";
import { resolveTemplateIconSource } from "@/web/lib/utils/app-icon.utils";
import { installationSettingsUrl } from "@/web/lib/utils/github-installation.utils";
import { Toast } from "@/web/lib/utils/toast.utils";
import { type ConnectRegistry, ContainerImagePage, type QuickCreate, useConnectRegistry } from "./container-image-page";
import { DatabaseVersionPage, type NewDatabase } from "./database-version-page";
import { MenuHeader, MenuRow } from "./menu-rows";
import { branchBusyKey, useNewMenuLink, useRegisterNewMenu } from "./new-menu";
import { type AddFromBranch, type PickedRepository, RepositoryBranchPage } from "./repository-branch-page";
import { versionsHint } from "./template-detail.utils";

type Page = "root" | "github" | "database" | "file" | "image" | "repository" | "version";
/** The pages that list rows to search; a database's version is a choice of its own. */
type ListPage = Exclude<Page, "version">;

const PAGES: Record<Exclude<ListPage, "root">, { title: string; description: string; placeholder: string }> = {
    github: {
        title: "GitHub Repository",
        description: "Fastploy builds the code and runs it.",
        placeholder: "Search repositories…",
    },
    database: {
        title: "Database",
        description: "Pick one, then its version.",
        placeholder: "Search databases…",
    },
    file: {
        title: "fastploy.yaml",
        description: "Pick a repository that has this file. Its Apps follow it.",
        placeholder: "Search repositories…",
    },
    image: {
        title: "Container Image",
        description: "Type an image's name, or browse a registry.",
        placeholder: "Image name, like nginx:alpine or ghcr.io/acme/web:1.2",
    },
    repository: {
        title: "Branch",
        description: "Pick the branch to build and run.",
        placeholder: "Search branches…",
    },
};

type RepositoryGroup = { installation: GitHubInstallationViewModel; repositories: GitHubRepositoryViewModel[] };
type Repositories = { loading: boolean; groups: RepositoryGroup[]; failed: boolean };
type PickRepository = (installation: GitHubInstallationViewModel, repository: GitHubRepositoryViewModel) => void;
/** Where a pick that opens its own step came from, so going back returns there with that search. */
type Origin = { from: Page; search: string };
/** The Environment an App is added to. */
type Place = { projectId: string; environmentId: string };
/** The Environment the menu adds to, named for assistive technology. */
export type MenuTarget = Place & { environmentName?: string };

/**
 * The tab of the panel an added App opens on: Variables for one with a source, to set before its first deploy; the
 * Overview of an empty one, where its source is chosen.
 */
const ADDED_TAB: Record<Parameters<QuickCreate>[1]["kind"], string | undefined> = {
    github: "variables",
    image: "variables",
    empty: undefined,
};

const NO_INSTALLATIONS: GitHubInstallationViewModel[] = [];
const LOADING_REPOSITORIES: Repositories = { loading: true, groups: [], failed: false };
const NO_REPOSITORIES: Repositories = { loading: false, groups: [], failed: false };
const FIRST_ORIGIN: Origin = { from: "root", search: "" };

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
function useGitHubRepositories(open: boolean, installations: GitHubInstallationViewModel[], projectId: string) {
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
 * Whether the menu is open, the page it shows, that page's search, and the repository or database a step works on. A
 * link on the canvas, such as `?new=file`, opens it at its page, also where it was already drawn, and is dropped
 * however the menu closes.
 */
function useMenuPages() {
    const link = useNewMenuLink();
    const [open, setOpen] = useState(false);
    const [page, setPage] = useState<Page>("root");
    const [search, setSearch] = useState("");
    const [origin, setOrigin] = useState(FIRST_ORIGIN);
    const [picked, setPicked] = useState<PickedRepository>();
    const [database, setDatabase] = useState<TemplateOption>();
    // Adjusted during render, no effect needed.
    const [linked, setLinked] = useState(false);
    if (Boolean(link) !== linked) {
        setLinked(Boolean(link));
        if (link) {
            setPage(link.page);
            setSearch("");
        }
    }
    const go = (next: Page, keepSearch = "") => {
        setPage(next);
        setSearch(keepSearch);
    };
    /** Opens a step that goes back to this page, with its search. */
    const step = (next: Page) => {
        setOrigin({ from: page, search });
        go(next);
    };
    return {
        open: open || Boolean(link),
        page,
        search,
        setSearch,
        go,
        back: () => (page === "repository" || page === "version" ? go(origin.from, origin.search) : go("root")),
        close: () => {
            setOpen(false);
            link?.forget();
        },
        picked,
        pickRepository: ((installation, repository) => {
            setPicked({ installation, repository });
            step("repository");
        }) satisfies PickRepository,
        database,
        pickDatabase: (template: TemplateOption) => {
            setDatabase(template);
            step("version");
        },
        // Reset on open rather than on close, so the closing animation finishes on the page it started from.
        show: (start: Page = "root") => {
            go(start);
            setOpen(true);
        },
    };
}

/**
 * Adds one thing at a time, then closes the menu and opens the address `add` answers with: on the canvas, the panel
 * of what was added.
 */
function useRun(close: () => void) {
    const navigate = useNavigate();
    const [busy, setBusy] = useState<string>();
    const run = async (
        key: string,
        add: () => Promise<string | undefined>,
        open: (href: string) => unknown = (href) => navigate({ href, resetScroll: false }),
    ) => {
        if (busy) return;
        setBusy(key);
        try {
            const href = await add();
            if (!href) return;
            close();
            await open(href);
        } finally {
            setBusy(undefined);
        }
    };
    return { busy, run };
}

type Run = ReturnType<typeof useRun>["run"];

/**
 * Each way the menu adds something, through `run`: Apps by source, databases, a fastploy.yaml and a Compose import.
 * None deploys: what is added waits on the canvas until the deploy bar deploys it with the rest.
 */
function useAdders(run: Run, place: Place, picked?: PickedRepository) {
    const quickSource = useApiMutation(appContracts.createAppFromQuickSource, { problems: "caller" });
    const fromTemplate = useApiMutation(appContracts.createAppsFromTemplate, { problems: "caller" });
    const linkFileStack = useApiMutation(appContracts.linkFileStack, { problems: "caller" });
    const { projectId, environmentId } = place;

    const quickCreate: QuickCreate = (key, source, label) =>
        run(key, async () => {
            const created = await Toast.fromMutation(
                () => quickSource.mutateAsync({ params: { projectId }, body: { environmentId, source } }),
                ({ message }) => message,
                `Adding ${label}…`,
            );
            return created && appPath({ ...place, appId: created.appId, tab: ADDED_TAB[source.kind] });
        });

    const addDatabase = (template: TemplateOption, choice: NewDatabase) =>
        run(`template:${template.name}`, async () => {
            const created = await Toast.fromMutation(
                () =>
                    fromTemplate.mutateAsync({
                        params: { projectId },
                        body: { environmentId, templateName: template.name, ...choice },
                    }),
                ({ message }) => message,
                `Adding ${template.name}…`,
            );
            const appId = created?.appIds[0];
            return appId && appPath({ ...place, appId });
        });

    const addFromBranch: AddFromBranch = (branch, rootDirectory) => {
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
        );
    };

    const linkFile: PickRepository = (installation, repository) =>
        void run(`file:${repository.id}`, async () => {
            const linked = await Toast.fromMutation(
                () =>
                    linkFileStack.mutateAsync({
                        params: { projectId },
                        body: {
                            environmentId,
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

    // The canvas opens a Compose import from its query, so the query changes in place.
    const importCompose = () =>
        run(
            "compose",
            async () => {
                const query = new URLSearchParams(window.location.search);
                query.set("import", "compose");
                return `${environmentPath(place)}?${query}`;
            },
            (href) => window.history.pushState(null, "", href),
        );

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
 * The one entry point for adding anything to an Environment: a command menu whose first page lists every source, and
 * whose search also finds every database and the repositories the GitHub App reaches. A repository asks for its
 * branch, set to its default, and a database for its version, set to the recommended one; its size changes later in
 * its settings. What is added opens on the canvas without deploying, so several can be added and then deployed
 * together from the deploy bar.
 */
export default function CreateProjectActions({
    target,
    githubInstallations = NO_INSTALLATIONS,
    templates,
    canConnectGitHub = false,
    trigger = { label: "New" },
}: {
    target: MenuTarget;
    githubInstallations?: GitHubInstallationViewModel[];
    /** Every template, passed from the server as options so the template module never reaches the browser. */
    templates: TemplateOption[];
    /** Admins install the GitHub App; others ask one. */
    canConnectGitHub?: boolean;
    /** The button that opens the menu, with a tip over it on hover or focus. */
    trigger?: { label: string; tip?: ReactNode };
}) {
    const menu = useMenuPages();
    const { open, page, search, setSearch, go, back, close, show, picked, database } = menu;
    const { busy, run } = useRun(close);
    const registry = useConnectRegistry();
    const installations = useMemo(
        () => githubInstallations.filter(({ suspendedAt, removedAt }) => !suspendedAt && !removedAt),
        [githubInstallations],
    );
    const place = { projectId: target.projectId, environmentId: target.environmentId };
    const repositories = useGitHubRepositories(open, installations, place.projectId);

    const { quickCreate, addDatabase, addFromBranch, linkFile, importCompose } = useAdders(run, place, picked);
    useOpenFromCanvas(show, importCompose);

    const onRoot = page === "root";
    const title = `Add to ${target.environmentName ?? "this Environment"}`;

    return (
        <>
            <TriggerTip tip={trigger.tip}>
                <Button onClick={() => show()}>
                    <Plus /> {trigger.label}
                </Button>
            </TriggerTip>
            <Dialog open={open} onOpenChange={(next) => (next ? show() : close())}>
                <DialogContent
                    size="lg"
                    className="add-menu top-[12vh] translate-y-0"
                    onEscapeKeyDown={(event) => {
                        if (onRoot) return;
                        event.preventDefault();
                        back();
                    }}
                >
                    {page === "version" ? (
                        database && (
                            <DatabaseVersionPage
                                key={database.name}
                                projectId={place.projectId}
                                environmentId={place.environmentId}
                                template={database}
                                busy={busy === `template:${database.name}`}
                                back={back}
                                add={(choice) => void addDatabase(database, choice)}
                            />
                        )
                    ) : (
                        <MenuCommand
                            key={page}
                            title={title}
                            page={page}
                            search={search}
                            setSearch={setSearch}
                            back={back}
                            emptyMessage={showsEmptyMessage(page, repositories)}
                        >
                            <PageRows
                                projectId={place.projectId}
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
                                pickDatabase={menu.pickDatabase}
                                pickRepository={menu.pickRepository}
                                linkFile={linkFile}
                                setSearch={setSearch}
                                connectRegistry={registry.connect}
                            />
                        </MenuCommand>
                    )}
                    {registry.dialog}
                </DialogContent>
            </Dialog>
        </>
    );
}

/** The canvas opens the menu from its dock, its empty state and the N key, at the page they name. */
function useOpenFromCanvas(show: (start?: Page) => void, importCompose: () => Promise<unknown>) {
    useRegisterNewMenu((start) => {
        if (start === "compose") void importCompose();
        else show(start);
    });
}

/** A page of the menu: its way back, its search, its rows and its keys. */
function MenuCommand({
    title,
    page,
    search,
    setSearch,
    back,
    emptyMessage,
    children,
}: {
    /** The first page's. */
    title: string;
    page: ListPage;
    search: string;
    setSearch: (search: string) => void;
    back: () => void;
    emptyMessage: boolean;
    children: ReactNode;
}) {
    const pageInfo = page === "root" ? undefined : PAGES[page];
    return (
        <Command shouldFilter={page !== "image"}>
            <MenuHeader
                title={pageInfo?.title ?? title}
                description={pageInfo?.description ?? "It waits on the canvas until you press Deploy."}
                back={pageInfo && back}
            />
            {/* Each page mounts its own input; a click on a row would leave the focus on the dialog. */}
            <CommandInput
                autoFocus
                value={search}
                onValueChange={setSearch}
                placeholder={pageInfo?.placeholder ?? "Search databases, repositories…"}
                onKeyDown={(event) => {
                    if (isBackKey(event.key, search, page)) {
                        event.preventDefault();
                        back();
                    }
                }}
            />
            <CommandList className="max-h-[min(440px,56vh)] p-2">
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
    projectId: string;
    picked?: PickedRepository;
    addFromBranch: AddFromBranch;
    page: ListPage;
    search: string;
    busy?: string;
    templates: TemplateOption[];
    installations: GitHubInstallationViewModel[];
    repositories: Repositories;
    canConnectGitHub: boolean;
    go: (page: Page, keepSearch?: string) => void;
    importCompose: () => void;
    quickCreate: QuickCreate;
    pickDatabase: (template: TemplateOption) => void;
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
            return <TemplateRows templates={props.templates} pickDatabase={props.pickDatabase} />;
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
    pickDatabase,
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
    | "pickDatabase"
    | "pickRepository"
>) {
    const image = search.trim();
    const addEmptyApp = {
        busy: busy === "empty",
        onSelect: () => void quickCreate("empty", { kind: "empty" }, "App"),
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
                    detail="Build and run your code"
                    onSelect={() => go("github")}
                    next
                />
                <MenuRow
                    icon={Database}
                    label="Database"
                    detail={templates.map(({ name }) => name).join(", ")}
                    keywords={["db", "sql", "storage"]}
                    onSelect={() => go("database")}
                    next
                />
                <MenuRow
                    icon={Docker}
                    label="Container Image"
                    detail="Run a ready-made image from any registry"
                    keywords={["docker", "image", "registry"]}
                    onSelect={() => go("image")}
                    next
                />
                <MenuRow
                    icon={FileCode}
                    label="fastploy.yaml"
                    detail="Apps defined in your repository"
                    keywords={["infrastructure as code", "iac", "config", "yaml", "file", "stack", "stacks"]}
                    onSelect={() => go("file")}
                    next
                />
                <MenuRow
                    icon={FileImport}
                    label="Import Compose"
                    detail="Each service becomes an App"
                    keywords={["docker compose", "yaml", "stack"]}
                    busy={busy === "compose"}
                    onSelect={importCompose}
                />
                <MenuRow icon={Terminal} label="Empty App" detail="Choose its source later" {...addEmptyApp} />
            </CommandGroup>
            {image && <TemplateRows heading="Databases" templates={templates} pickDatabase={pickDatabase} />}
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
    pickDatabase,
}: Pick<PageRowsProps, "templates" | "pickDatabase"> & { heading?: string }) {
    return (
        <CommandGroup heading={heading}>
            {templates.map((template) => (
                <TemplateRow key={template.name} template={template} onSelect={() => pickDatabase(template)} />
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

/** The menu's keys; on a repository's branches or an image, Enter adds it to the canvas. */
function MenuKeys({ page }: { page: ListPage }) {
    const adds = page === "repository" || page === "image";
    return (
        <div className="flex items-center gap-4 border-t px-4 py-3 text-label-12 text-muted-foreground max-md:hidden">
            <span>
                <Kbd>↑</Kbd>
                <Kbd>↓</Kbd> to move
            </span>
            <span>
                <Kbd>↵</Kbd> {adds ? "to add" : "to choose"}
            </span>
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

/** "1.2K deploys · 98% succeed", from the counts the server sends once a template has enough deploys. */
const statsHint = (stats: TemplateOption["stats"]) =>
    stats && `${formatCount(stats.deploys)} deploys · ${formatPercent(stats.successRate * 100)} succeed`;

/** A database, found by its name, what it is for and its versions; picking it asks for its version. */
function TemplateRow({ template, onSelect }: { template: TemplateOption; onSelect: () => void }) {
    return (
        <MenuRow
            image={resolveTemplateIconSource(template.iconName)}
            icon={Stack}
            label={template.name}
            detail={[template.description, statsHint(template.stats)].filter(Boolean).join(" · ")}
            hint={versionsHint(template)}
            keywords={[template.description, "database", ...template.versions.map(({ value }) => value)]}
            next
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
                    <Skeleton className="size-4" />
                    <Skeleton className="h-3.5 w-48" />
                </div>
            ))}
        </div>
    );
}
