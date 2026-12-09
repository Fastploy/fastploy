import {
    IconAlertCircleFilled as AlertCircle,
    IconCheck as Check,
    IconBrandGithub as GithubIcon,
    IconFileCode,
    IconStack2,
    IconVariable,
    IconLoader2 as Loader2,
    IconSearch as Search,
    IconUpload as Upload,
} from "@tabler/icons-react";
import { useNavigate } from "@tanstack/react-router";
import { type Dispatch, type ReactNode, useCallback, useEffect, useId, useReducer, useRef, useState } from "react";
import { toast } from "sonner";
import { appContracts } from "@/shared/contracts/app";
import type { GitHubInstallationViewModel, GitHubRepositoryViewModel } from "@/shared/model/github-app.model";
import type {
    PublicStackService,
    SaveStackDraftInput,
    StackAnalysis,
    StackIssue,
    StackService,
} from "@/shared/model/stack.model";
import { stackIssueKey, uniqueStackIssues } from "@/shared/utils/stack-issues.utils";
import { ComposeEditor } from "@/web/components/custom/compose-editor";
import { EnvironmentVariableEditor } from "@/web/components/custom/environment-variable-editor";
import { SearchableSelect } from "@/web/components/custom/searchable-select";
import { type SettingsSectionItem, SettingsSections } from "@/web/components/custom/settings-sections";
import { StackServiceIdentity } from "@/web/components/custom/stack-service-details";
import { Button } from "@/web/components/ui/button";
import { Input } from "@/web/components/ui/input";
import { Label } from "@/web/components/ui/label";
import { Link } from "@/web/components/ui/link";
import { ListRow, ListRowGroup } from "@/web/components/ui/list-row";
import { SegmentedControl, SegmentedControlItem } from "@/web/components/ui/segmented-control";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/web/components/ui/select";
import { Switch } from "@/web/components/ui/switch";
import { useApiContext } from "@/web/lib/api/api-provider";
import { useApiMutation } from "@/web/lib/api/use-api";
import { Actions } from "@/web/lib/utils/actions.utils";
import { imageReferenceLabel } from "@/web/lib/utils/app-source.utils";
import { Toast } from "@/web/lib/utils/toast.utils";
import { cn } from "@/web/lib/utils/utils";
import { importedAppsPath, importReadiness, publicService, serviceSummary } from "./stack-setup.utils";
import type { StackSetupEvent, StackSetupState } from "./stack-setup-state";
import {
    createStackSetupState,
    getGitHubStackSelection,
    getStackSetupSource,
    stackSetupReducer,
} from "./stack-setup-state";
import { useDeployStack } from "./use-deploy-stack";

const starterCompose = `services:
  web:
    image: nginx:1.27-alpine
    ports:
      - "80:80"
    environment:
      APP_ENV: \${APP_ENV:-production}

  cache:
    image: redis:7.4-alpine
    expose:
      - "6379"
    volumes:
      - cache-data:/data

volumes:
  cache-data:
`;

type Selection = {
    githubAppInstallationId: string;
    githubRepositoryId: string;
    githubRepositoryOwner: string;
    githubRepositoryName: string;
};

/**
 * Picking a Compose file from GitHub: account, repository, branch, then file. Each pick starts a
 * request; results from a request that a later pick replaced are ignored.
 */
function useGitHubComposeSource(
    projectId: string,
    github: StackSetupState["github"],
    dispatch: Dispatch<StackSetupEvent>,
) {
    const { client } = useApiContext();
    const requestVersion = useRef(0);
    // Stable, so the live check does not rerun on every render.
    const nextRequest = useCallback(() => ++requestVersion.current, []);
    const selection = getGitHubStackSelection(github);
    const finish = (request: number) => dispatch({ type: "result", request, result: { kind: "finished" } });

    const loadFile = async (
        nextSelection = selection,
        nextBranch = github.branch,
        nextPath = github.composePath,
        request = nextRequest(),
    ) => {
        if (!nextSelection || !nextBranch || !nextPath) return;
        dispatch({ type: "start", request, selection: { kind: "load" } });
        try {
            const file = await Actions.reported(
                client.call(appContracts.readStackComposeFile, {
                    params: { projectId },
                    query: { ...nextSelection, branch: nextBranch, path: nextPath },
                }),
            );
            dispatch({ type: "result", request, result: { kind: "file", ...file } });
        } finally {
            finish(request);
        }
    };

    const discoverFiles = async (nextSelection: Selection, nextBranch: string, request: number) => {
        const files = await Actions.reported(
            client.call(appContracts.findStackComposeFiles, {
                params: { projectId },
                query: { ...nextSelection, branch: nextBranch },
            }),
        );
        if (request !== requestVersion.current) return;
        const preferred = files[0] ?? "compose.yaml";
        dispatch({ type: "result", request, result: { kind: "files", items: files, path: preferred } });
        if (files[0]) await loadFile(nextSelection, nextBranch, preferred, request);
    };

    const chooseInstallation = (id: string) =>
        Actions.handle(async () => {
            const request = nextRequest();
            dispatch({ type: "start", request, selection: { kind: "account", id } });
            try {
                const items = await Actions.reported(
                    client.call(appContracts.listProjectRepositories, {
                        params: { projectId },
                        query: { installationId: id },
                    }),
                );
                dispatch({ type: "result", request, result: { kind: "repositories", items } });
            } finally {
                finish(request);
            }
        });

    const loadBranches = async (repository: GitHubRepositoryViewModel, request: number) => {
        const nextSelection = {
            githubAppInstallationId: github.installationId,
            githubRepositoryId: repository.id,
            githubRepositoryOwner: repository.owner,
            githubRepositoryName: repository.name,
        };
        const items = await Actions.reported(
            client.call(appContracts.listStackBranches, { params: { projectId }, query: nextSelection }),
        );
        if (request !== requestVersion.current) return;
        const preferred = items.includes(repository.defaultBranch) ? repository.defaultBranch : (items[0] ?? "");
        dispatch({ type: "result", request, result: { kind: "branches", items, branch: preferred } });
        if (preferred) await discoverFiles(nextSelection, preferred, request);
    };

    const chooseRepository = (id: string) =>
        Actions.handle(async () => {
            const selected = github.repositories.find((item) => item.id === id);
            if (!selected || !github.installationId) return;
            const request = nextRequest();
            dispatch({ type: "start", request, selection: { kind: "repository", id } });
            try {
                await loadBranches(selected, request);
            } finally {
                finish(request);
            }
        });

    const chooseBranch = (nextBranch: string) =>
        Actions.handle(async () => {
            const request = nextRequest();
            dispatch({ type: "start", request, selection: { kind: "branch", branch: nextBranch } });
            try {
                if (selection) await discoverFiles(selection, nextBranch, request);
            } finally {
                finish(request);
            }
        });

    const controls: GitHubSourcePickerProps["controls"] = {
        chooseInstallation,
        chooseRepository,
        chooseBranch,
        loadFile: (path) => void Actions.handle(() => loadFile(selection, github.branch, path)),
        changePath: (value) => dispatch({ type: "path", value, request: nextRequest() }),
    };
    return { selection, controls, nextRequest };
}

/** The Compose YAML, pasted, uploaded or from the example. */
function ComposeSourceFields({ sourceYaml, dispatch }: { sourceYaml: string; dispatch: Dispatch<StackSetupEvent> }) {
    const upload = (file: File) =>
        void Actions.handle(async () => {
            if (file.size > 256_000) {
                toast.error("Compose files must be smaller than 256 KB.");
                return;
            }
            try {
                dispatch({ type: "edit", patch: { sourceYaml: await file.text() } });
            } catch {
                toast.error("Could not read the Compose file.");
            }
        });
    return (
        <div className="space-y-3">
            <ComposeEditor
                value={sourceYaml}
                onChange={(value) => dispatch({ type: "edit", patch: { sourceYaml: value } })}
            />
            <div className="flex flex-wrap items-center gap-2">
                <Button variant="outline" size="sm" asChild>
                    <label htmlFor="compose-upload" className="cursor-pointer">
                        <Upload /> Upload file
                    </label>
                </Button>
                <input
                    id="compose-upload"
                    type="file"
                    accept=".yaml,.yml"
                    className="sr-only"
                    onChange={(event) => {
                        const file = event.target.files?.[0];
                        if (file) upload(file);
                    }}
                />
                {!sourceYaml && (
                    <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => dispatch({ type: "edit", patch: { sourceYaml: starterCompose } })}
                    >
                        Use example
                    </Button>
                )}
            </div>
        </div>
    );
}

/** A name the Stack gets when nobody typed one: the repository, or the Compose file's own `name`. */
function defaultStackName(state: StackSetupState) {
    const repository = state.github.repositories.find(({ id }) => id === state.github.repositoryId);
    if (state.draft.sourceType === "GITHUB" && repository) return repository.name;
    return state.analysis?.spec?.name || "compose";
}

/** Services whose Compose file publishes a port get a public domain unless someone switches it off. */
function defaultPublicServices(analysis: StackAnalysis | undefined): string[] {
    return (analysis?.spec?.services ?? [])
        .filter((service) => isWebService(service) && service.ports.some(({ published }) => published !== undefined))
        .map(({ name }) => name);
}

function isWebService(service: StackService) {
    return (service.configuration?.appType ?? "APP") === "APP";
}

/** Checks the draft as it changes, the way a linter does, so problems show next to the editor. */
function useLiveAnalysis(
    projectId: string,
    state: StackSetupState,
    dispatch: Dispatch<StackSetupEvent>,
    nextRequest: () => number,
) {
    const { client } = useApiContext();
    const { name, sourceYaml, envFile } = state.draft;
    const stackName = name.trim() || "compose";
    useEffect(() => {
        if (!sourceYaml.trim()) return;
        const timer = setTimeout(() => {
            const request = nextRequest();
            dispatch({ type: "start", request, selection: { kind: "load" } });
            void Actions.handle(async () => {
                try {
                    const analysis = await Actions.reported(
                        client.call(appContracts.analyzeStackDraft, {
                            params: { projectId },
                            body: { name: stackName, sourceYaml, envFile },
                        }),
                    );
                    dispatch({ type: "result", request, result: { kind: "analysis", analysis } });
                } finally {
                    dispatch({ type: "result", request, result: { kind: "finished" } });
                }
            });
        }, 500);
        return () => clearTimeout(timer);
    }, [client, projectId, stackName, sourceYaml, envFile, dispatch, nextRequest]);
}

/**
 * Which services get a public domain: defaults from the file, then whatever the person switches. A
 * service without a Compose port also needs the port its container listens on, 80 unless changed.
 */
function usePublicServices(analysis: StackAnalysis | undefined) {
    const [chosen, setChosen] = useState<Record<string, boolean>>({});
    const [ports, setPorts] = useState<Record<string, string>>({});
    const defaults = new Set(defaultPublicServices(analysis));
    const isPublic = (name: string) => chosen[name] ?? defaults.has(name);
    const portOf = (name: string) => ports[name] ?? "80";
    const services = (analysis?.spec?.services ?? []).filter(
        (service) => isWebService(service) && isPublic(service.name),
    );
    return {
        isPublic,
        toggle: (name: string, value: boolean) => setChosen((current) => ({ ...current, [name]: value })),
        portOf,
        setPort: (name: string, value: string) => setPorts((current) => ({ ...current, [name]: value })),
        publicServices: services.map((service) => publicService(service, portOf(service.name))),
    };
}

type PublicUrls = ReturnType<typeof usePublicServices>;

/** Imports the draft and opens its first App; the button waits while the import runs. */
function useComposeImport(
    props: StackSetupProps,
    stackName: string,
    envFile: string,
    publicServices: PublicStackService[],
) {
    const navigate = useNavigate();
    const [importId] = useState(() => crypto.randomUUID());
    const importStack = useApiMutation(appContracts.importCompose, { problems: "caller" });
    const deploy = useDeployStack();
    const { projectId, environmentId, onImported } = props;
    const saving = importStack.isPending;
    const save = async (source: SaveStackDraftInput["source"]) => {
        const draft = { environmentId, name: stackName, envFile, source };
        const imported = await Toast.fromMutation(
            () => importStack.mutateAsync({ params: { projectId }, body: { draft, importId, publicServices } }),
            "Apps imported",
            "Importing Compose…",
            { action: ({ stackId }) => ({ label: "Deploy", onClick: () => void deploy(stackId) }) },
        );
        if (!imported) return;
        // A service that could not get its domain is named, as the import's own message did.
        for (const note of imported.notes) toast.warning(note);
        onImported?.(imported.appIds);
        await navigate({ href: importedAppsPath(projectId, environmentId, imported.appIds), resetScroll: false });
    };
    return { save, saving };
}

type StackSetupProps = {
    projectId: string;
    environmentId: string;
    githubInstallations: GitHubInstallationViewModel[];
    initialYaml?: string;
    onImported?: (appIds: string[]) => void;
};

export default function StackSetup(props: StackSetupProps) {
    const { projectId, githubInstallations, initialYaml = "" } = props;
    const [state, dispatch] = useReducer(stackSetupReducer, initialYaml, createStackSetupState);
    const github = useGitHubComposeSource(projectId, state.github, dispatch);
    const draftSource = getStackSetupSource(state);
    useLiveAnalysis(projectId, state, dispatch, github.nextRequest);
    const urls = usePublicServices(state.analysis);
    const stackName = state.draft.name.trim() || defaultStackName(state);
    const { save, saving } = useComposeImport(props, stackName, state.draft.envFile, urls.publicServices);
    const readiness = importReadiness({
        sourceYaml: state.draft.sourceYaml,
        checking: state.operation.loading,
        analysis: state.analysis,
        hasSource: Boolean(draftSource),
        publicServices: urls.publicServices,
    });
    const source = (
        <SourceSection
            state={state}
            dispatch={dispatch}
            github={github}
            stackName={stackName}
            githubInstallations={githubInstallations}
        />
    );

    return (
        <div className="flex min-w-0 flex-col">
            <SettingsSections filterable={false} sections={setupSections(state, dispatch, source, urls)} />
            <ImportFooter
                readiness={readiness}
                saving={saving}
                count={state.analysis?.spec?.services.length}
                onImport={() => draftSource && void save(draftSource)}
            />
        </div>
    );
}

/** Source and Variables always; Services once the file names some. */
function setupSections(
    state: StackSetupState,
    dispatch: Dispatch<StackSetupEvent>,
    source: ReactNode,
    urls: PublicUrls,
): SettingsSectionItem[] {
    const sections: SettingsSectionItem[] = [
        {
            id: "source",
            title: "Source",
            icon: <IconFileCode />,
            content: source,
        },
        {
            id: "variables",
            title: "Variables",
            description: (
                <>
                    Values for{" "}
                    <code className="font-mono">
                        {"$"}
                        {"{NAME}"}
                    </code>{" "}
                    in the file.
                </>
            ),
            icon: <IconVariable />,
            content: (
                <div className="space-y-3">
                    <MissingVariables analysis={state.analysis} />
                    <EnvironmentVariableEditor
                        value={state.draft.envFile}
                        onChange={(value) => dispatch({ type: "edit", patch: { envFile: value } })}
                        emptyMessage="No values yet."
                    />
                </div>
            ),
        },
    ];
    if (state.analysis?.spec) {
        sections.push({
            id: "services",
            title: "Services",
            description: "Choose which services get a public domain.",
            icon: <IconStack2 />,
            content: <ServiceRows analysis={state.analysis} urls={urls} />,
        });
    }
    return sections;
}

/** The footer's sentence says what Import will do, or exactly what it waits for. */
function ImportFooter({
    readiness,
    saving,
    count,
    onImport,
}: {
    readiness: { ready: boolean; message: string };
    saving: boolean;
    count?: number;
    onImport: () => void;
}) {
    return (
        <div className="sticky bottom-0 z-raised -mx-6 flex flex-wrap items-center justify-between gap-3 border-t bg-background px-6 py-4">
            <p
                className={cn("text-copy-13", readiness.ready ? "text-muted-foreground" : "text-foreground")}
                aria-live="polite"
            >
                {readiness.message}
            </p>
            <Button disabled={!readiness.ready || saving} onClick={onImport}>
                {saving && <Loader2 className="animate-spin" />}
                {count ? `Import ${count} ${count === 1 ? "App" : "Apps"}` : "Import"}
            </Button>
        </div>
    );
}

function SourceSection({
    state,
    dispatch,
    github,
    stackName,
    githubInstallations,
}: {
    state: StackSetupState;
    dispatch: Dispatch<StackSetupEvent>;
    github: ReturnType<typeof useGitHubComposeSource>;
    stackName: string;
    githubInstallations: GitHubInstallationViewModel[];
}) {
    const { name, sourceType, sourceYaml } = state.draft;
    return (
        <div className="space-y-6">
            <div className="flex flex-col gap-3">
                <Label htmlFor="compose-group-name">Stack name</Label>
                <Input
                    id="compose-group-name"
                    value={name}
                    onChange={(event) => dispatch({ type: "edit", patch: { name: event.target.value } })}
                    placeholder={stackName}
                />
            </div>
            <SegmentedControl
                aria-label="Compose source"
                value={sourceType}
                onValueChange={(value) =>
                    dispatch({
                        type: "source-type",
                        value: value === "GITHUB" ? "GITHUB" : "INLINE",
                        request: github.nextRequest(),
                    })
                }
            >
                <SegmentedControlItem value="INLINE">Paste or upload</SegmentedControlItem>
                <SegmentedControlItem value="GITHUB">
                    <GithubIcon /> From GitHub
                </SegmentedControlItem>
            </SegmentedControl>
            {sourceType === "GITHUB" && (
                <GitHubSourcePicker
                    source={state.github}
                    selection={github.selection}
                    installations={githubInstallations}
                    loading={state.operation.loading}
                    controls={github.controls}
                />
            )}
            <ComposeSourceFields sourceYaml={sourceYaml} dispatch={dispatch} />
            <ComposeCheck sourceYaml={sourceYaml} checking={state.operation.loading} analysis={state.analysis} />
        </div>
    );
}

/** The live check under the editor: checking, the problems by line, or how many services it found. */
function ComposeCheck({
    sourceYaml,
    checking,
    analysis,
}: {
    sourceYaml: string;
    checking: boolean;
    analysis: StackAnalysis | undefined;
}) {
    if (!sourceYaml.trim()) return null;
    if (checking || !analysis) {
        return (
            <p className="flex items-center gap-2 text-copy-13 text-muted-foreground">
                <Loader2 className="size-4 animate-spin" /> Checking…
            </p>
        );
    }
    const errors = uniqueStackIssues(analysis.issues).filter(({ severity }) => severity === "ERROR");
    if (errors.length === 0) {
        const count = analysis.spec?.services.length ?? 0;
        return (
            <p className="flex items-center gap-2 text-copy-13 text-success">
                <Check className="size-4" /> {count} {count === 1 ? "service" : "services"} found
            </p>
        );
    }
    return <IssueList issues={errors} tone="danger" label="Problems in the Compose file" />;
}

function IssueList({ issues, tone, label }: { issues: StackIssue[]; tone: "danger" | "warning"; label: string }) {
    return (
        <ul className="space-y-2" aria-label={label}>
            {issues.map((issue) => (
                <li
                    key={stackIssueKey(issue)}
                    className={cn("flex gap-2 text-copy-13", tone === "danger" ? "text-danger" : "text-warning")}
                >
                    <AlertCircle className="mt-1 size-4 shrink-0" />
                    <span>
                        {issue.serviceName ? `${issue.serviceName}: ` : ""}
                        {issue.message}
                    </span>
                </li>
            ))}
        </ul>
    );
}

function MissingVariables({ analysis }: { analysis: StackAnalysis | undefined }) {
    const missing = analysis?.missingVariables ?? [];
    if (missing.length === 0) return null;
    return (
        <p className="text-copy-13 text-warning">
            No value for <span className="font-mono">{missing.join(", ")}</span>. Add below or keep the file&apos;s
            default.
        </p>
    );
}

/** One row per service, like Volumes and Domains in the App panel, and its warnings underneath. */
function ServiceRows({ analysis, urls }: { analysis: StackAnalysis; urls: PublicUrls }) {
    const warnings = uniqueStackIssues(analysis.issues).filter(
        ({ severity, code }) => severity === "WARNING" && code !== "PUBLISHED_PORT_REVIEW",
    );
    return (
        <div className="space-y-4">
            <ListRowGroup role="list">
                {analysis.spec?.services.map((service) => (
                    <ServiceRow key={service.name} service={service} urls={urls} />
                ))}
            </ListRowGroup>
            {warnings.length > 0 && <IssueList issues={warnings} tone="warning" label="Things to check" />}
        </div>
    );
}

function ServiceRow({ service, urls }: { service: StackService; urls: PublicUrls }) {
    const switchId = useId();
    return (
        <ListRow role="listitem" density="comfortable" className="gap-4">
            <div className="min-w-0 flex-1 space-y-1">
                <StackServiceIdentity service={service} />
                <p className="truncate font-mono text-copy-13 text-muted-foreground">
                    {service.image ? imageReferenceLabel(service.image) : service.build?.dockerfile}
                </p>
                <p className="text-copy-13 text-muted-foreground">{serviceSummary(service)}</p>
            </div>
            {isWebService(service) && (
                <div className="flex shrink-0 items-center gap-2">
                    {urls.isPublic(service.name) && service.ports.length === 0 && (
                        <ListeningPortInput service={service.name} urls={urls} />
                    )}
                    <Label htmlFor={switchId} className="text-copy-13 text-muted-foreground">
                        Public domain
                    </Label>
                    <Switch
                        id={switchId}
                        checked={urls.isPublic(service.name)}
                        onCheckedChange={(value) => urls.toggle(service.name, value)}
                    />
                </div>
            )}
        </ListRow>
    );
}

/** The port a public service without Compose ports listens on; its public domain routes there. */
function ListeningPortInput({ service, urls }: { service: string; urls: PublicUrls }) {
    const inputId = useId();
    return (
        <>
            <Label htmlFor={inputId} className="text-copy-13 text-muted-foreground">
                Port
            </Label>
            <Input
                id={inputId}
                type="number"
                inputMode="numeric"
                min={1}
                max={65_535}
                required
                className="w-24"
                value={urls.portOf(service)}
                onChange={(event) => urls.setPort(service, event.target.value)}
            />
        </>
    );
}

function FieldSelect({
    label,
    value,
    placeholder,
    onChange,
    items,
    searchPlaceholder,
}: {
    label: string;
    value: string;
    placeholder: string;
    onChange: (value: string) => void;
    items: Array<{ value: string; label: string }>;
    searchPlaceholder?: string;
}) {
    const id = useId();
    return (
        <div className="flex flex-col gap-3">
            <Label htmlFor={id}>{label}</Label>
            <SearchableSelect
                value={value}
                items={items}
                placeholder={placeholder}
                searchPlaceholder={searchPlaceholder}
                onChange={onChange}
            />
        </div>
    );
}

type GitHubSourcePickerProps = {
    source: StackSetupState["github"];
    selection: Selection | undefined;
    installations: GitHubInstallationViewModel[];
    loading: boolean;
    controls: {
        chooseInstallation: (id: string) => Promise<void>;
        chooseRepository: (id: string) => Promise<void>;
        chooseBranch: (branch: string) => Promise<void>;
        loadFile: (path?: string) => void;
        changePath: (path: string) => void;
    };
};

function GitHubSourcePicker({ source, selection, installations, loading, controls }: GitHubSourcePickerProps) {
    return (
        <div className="space-y-4">
            {installations.length === 0 ? (
                <p className="text-copy-13 text-muted-foreground">
                    Connect GitHub first in{" "}
                    <Link className="text-foreground underline underline-offset-2" href="/settings/integrations">
                        Settings → Integrations
                    </Link>
                    .
                </p>
            ) : (
                <>
                    <FieldSelect
                        label="GitHub account"
                        value={source.installationId}
                        placeholder="Select account"
                        onChange={Actions.handler(controls.chooseInstallation)}
                        items={installations
                            .filter(({ suspendedAt, removedAt }) => !suspendedAt && !removedAt)
                            .map((item) => ({ value: item.id, label: item.accountLogin }))}
                    />
                    <FieldSelect
                        label="Repository"
                        value={source.repositoryId}
                        placeholder={loading ? "Loading…" : "Select repository"}
                        searchPlaceholder="Search repositories…"
                        onChange={Actions.handler(controls.chooseRepository)}
                        items={source.repositories.map((item) => ({ value: item.id, label: item.fullName }))}
                    />
                    <FieldSelect
                        label="Git branch"
                        value={source.branch}
                        placeholder="Select branch"
                        searchPlaceholder="Search branches…"
                        onChange={Actions.handler(controls.chooseBranch)}
                        items={source.branches.map((item) => ({ value: item, label: item }))}
                    />
                    <ComposePathField source={source} selection={selection} loading={loading} controls={controls} />
                </>
            )}
        </div>
    );
}

function ComposePathField({ source, selection, loading, controls }: Omit<GitHubSourcePickerProps, "installations">) {
    return (
        <div className="flex flex-col gap-3">
            <Label>Compose path</Label>
            <div className="flex gap-2">
                {source.composeFiles.length ? (
                    <Select value={source.composePath} onValueChange={controls.loadFile}>
                        <SelectTrigger>
                            <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                            {source.composeFiles.map((file) => (
                                <SelectItem key={file} value={file}>
                                    {file}
                                </SelectItem>
                            ))}
                        </SelectContent>
                    </Select>
                ) : (
                    <Input
                        value={source.composePath}
                        onChange={(event) => controls.changePath(event.target.value)}
                        placeholder="compose.yaml"
                    />
                )}
                <Button
                    type="button"
                    variant="outline"
                    size="icon"
                    aria-label="Load Compose file"
                    onClick={() => controls.loadFile()}
                    disabled={!selection || !source.branch || !source.composePath || loading}
                >
                    <Search />
                </Button>
            </div>
            {source.sourceCommitSha && (
                <p className="text-copy-13 text-muted-foreground">
                    Based on <span className="font-mono">{source.sourceCommitSha.slice(0, 7)}</span>
                </p>
            )}
        </div>
    );
}
