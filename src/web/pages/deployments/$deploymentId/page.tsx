import {
    IconGitBranch as Branch,
    IconSitemapFilled as Canvas,
    IconClockFilled as Clock,
    IconGitCommit as Commit,
    IconCopyFilled as Copy,
    IconCircleCheckFilled as Done,
    IconExternalLinkFilled as External,
    IconCircleXFilled as Failed,
    IconBrandGithubFilled as GitHub,
    IconDotsFilled as More,
    IconRefresh as Redeploy,
    IconArrowBackUp as RollBack,
    IconPlayerStopFilled as Stopped,
    IconTerminal2Filled as Terminal,
} from "@tabler/icons-react";
import { type ReactNode, type RefObject, useEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import type { OutputOf } from "@/shared/api/client";
import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";
import { dateParts, formatDuration } from "@/shared/format/date";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import type { DeploymentInfoModel } from "@/shared/model/deployment-info.model";
import { RolePermissionEnum } from "@/shared/model/role-extended.model";
import { describeStatus } from "@/shared/status/registry";
import { appPath, deploymentPath, environmentPath } from "@/shared/utils/dashboard-paths.utils";
import { gitCommitUrl, isGitSource } from "@/shared/utils/git-source.utils";
import BreadcrumbSetter from "@/web/components/breadcrumbs-setter";
import { ErrorBlock } from "@/web/components/custom/error-block";
import { ProductIcon } from "@/web/components/custom/product-icons";
import { RelativeTime } from "@/web/components/custom/relative-time";
import { Avatar } from "@/web/components/ui/avatar";
import { Button } from "@/web/components/ui/button";
import {
    DropdownMenu,
    DropdownMenuCheckboxItem,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuSeparator,
    DropdownMenuTrigger,
} from "@/web/components/ui/dropdown-menu";
import { Link } from "@/web/components/ui/link";
import { Loader } from "@/web/components/ui/loader";
import { Skeleton } from "@/web/components/ui/skeleton";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/web/components/ui/tooltip";
import { useAnnounce } from "@/web/lib/accessibility/live-announcer";
import { presentFailure, presentProblem } from "@/web/lib/api/problem-ui";
import { useApiQuery } from "@/web/lib/api/use-api";
import { useDateFormat } from "@/web/lib/hooks/use-date-format";
import { friendlyLines, useDeploymentLogStream } from "@/web/lib/hooks/use-deployment-log-stream";
import { useElapsedSeconds } from "@/web/lib/hooks/use-elapsed-seconds";
import { useAppStatus } from "@/web/lib/states/zustand.states";
import { Actions } from "@/web/lib/utils/actions.utils";
import { confirmingNote } from "@/web/lib/utils/app-replicas.utils";
import { shortImageLabel } from "@/web/lib/utils/app-source.utils";
import { cn } from "@/web/lib/utils/utils";
import { NodeMark } from "@/web/pages/project/$projectId/node-mark";
import { useAppDeploy } from "@/web/pages/project/app/$appId/app-action-buttons";
import { TriggerIcon } from "@/web/pages/project/app/$appId/overview/deployment-parts";
import {
    ACTIVE,
    deploymentOrigin,
    deploymentSourceId,
    deploymentTitle,
    getDeploySteps,
    withLiveStatus,
} from "@/web/pages/project/app/$appId/overview/deployments.utils";
import {
    useDeploymentHistory,
    useLiveDeploy,
    useRollBack,
} from "@/web/pages/project/app/$appId/overview/use-deployment-history";
import { useCancelDeployment } from "@/web/pages/project/app/$appId/use-cancel-deployment";
import { cliLogsCommand, copyText } from "../deployment-row-actions";
import { DeploymentLog } from "./deployment-log";
import {
    buildMethodFact,
    deploymentState,
    failureSummary,
    headButtons,
    type PageStep,
    pageSteps,
    relatedDeployments,
    tookSeconds,
} from "./deployment-page.utils";

type Page = OutputOf<typeof appContracts.getDeployment>;
type AppPage = OutputOf<typeof appContracts.getApp>;
type Other = NonNullable<Page["previous"]>;

/**
 * The short commit or digest that tells one Deployment from another, else the image it ran, or what stands in for one
 * with neither.
 */
const shortId = (deployment: Other) =>
    deploymentSourceId(deployment) ?? (deployment.image && shortImageLabel(deployment.image)) ?? "Deployment";

/**
 * One Deployment on its own page: the change it shipped as the title, where it is between Queued and Live, its whole
 * log, and what it runs and replaced. It reads again whenever its App changes, so its steps follow the rollout.
 */
export default function DeploymentPage({ deploymentId }: { deploymentId: string }) {
    const page = useApiQuery(appContracts.getDeployment, { params: { deploymentId } });
    const appId = page.data?.app.id;
    const app = useApiQuery(appContracts.getApp, { params: { appId: appId ?? "" } }, { enabled: Boolean(appId) });
    const error = page.error ?? app.error;
    return (
        <div className="page deployment">
            {!page.data || !app.data ? (
                <>
                    <BreadcrumbSetter items={CRUMBS} />
                    {error ? (
                        <ErrorBlock
                            presentation={
                                error instanceof ApiProblem
                                    ? presentProblem(error, { thing: "Deployment" })
                                    : presentFailure(error)
                            }
                        />
                    ) : (
                        <LoadingPage />
                    )}
                </>
            ) : (
                <LoadedDeployment page={page.data} appPage={app.data} />
            )}
        </div>
    );
}

const CRUMBS = [{ name: "Deployments", url: "/deployments" }];

/** The head, the steps and both columns at their sizes while the Deployment loads, so nothing moves. */
function LoadingPage() {
    return (
        <div className="contents" role="status" aria-label="Loading the Deployment">
            <div className="dhead">
                <Skeleton className="mark lg" />
                <div className="grow">
                    <Skeleton className="h-3.5 w-48" />
                    <Skeleton className="mt-2 h-6 w-80 max-w-full" />
                    <Skeleton className="mt-3 h-3.5 w-96 max-w-full" />
                </div>
            </div>
            <Skeleton className="pipe h-16" />
            <div className="dbody">
                <Skeleton className="logs" />
                <Skeleton className="h-56" />
            </div>
        </div>
    );
}

/** The App's live status for this Deployment, when it names it: its status and whether its rollout is confirming. */
function useLiveEntry(page: Page, history: DeploymentInfoModel[] | undefined) {
    const live = useLiveDeploy(page.app.id);
    const listed = history?.find(({ deploymentId }) => deploymentId === page.deployment.deploymentId);
    return listed ?? withLiveStatus([page.deployment], live)?.[0] ?? page.deployment;
}

/**
 * Where the Deployment is: its steps with the clock of the one under way and the note on a confirming rollout, the
 * state beside its App's name, and the line under each step.
 */
function useStrip(page: Page, entry: DeploymentInfoModel, builds: boolean) {
    const active = ACTIVE.has(entry.status);
    const elapsed = useElapsedSeconds(active ? entry.createdAt : undefined, active);
    const deployNote = useAppStatus((status) => {
        const live = status.appStatus.get(page.app.id);
        return live?.deploymentId === entry.deploymentId ? confirmingNote(live) : undefined;
    });
    const { timeZone } = useDateFormat();
    const timeOfDay = (at: Date) => {
        const parts = dateParts(at, timeZone);
        return parts ? `${parts.hour}:${parts.minute}` : "";
    };
    const steps = getDeploySteps(entry, builds, elapsed, deployNote);
    const label = describeStatus("app", entry.status).label;
    const state = deploymentState(entry, { steps, replicas: page.replicas, elapsed, label });
    return {
        state,
        // Without the clock and the Replica count, which change while it runs: only a new status is announced.
        phase: active ? label : state.text,
        strip: pageSteps(steps, { times: page.times, replicas: page.replicas, ended: !active, timeOfDay }),
        timeOfDay,
    };
}

/** Tells a screen reader when the Deployment moves on, such as from Building to Live, but not where it opened. */
function useAnnouncedPhase(appName: string, phase: string) {
    const announce = useAnnounce();
    const announced = useRef(phase);
    useEffect(() => {
        if (announced.current === phase) return;
        announced.current = phase;
        announce(`${appName}: ${phase}`);
    }, [announce, appName, phase]);
}

/** The Deployment's log as it streams: the lines held for the download, and those shown, in plain words unless asked. */
function useDeploymentLog(deploymentId: string, technical: boolean) {
    const { log, connection } = useDeploymentLogStream(deploymentId);
    const raw = useMemo(() => (log.tail ? [...log.lines, log.tail] : log.lines), [log]);
    const lines = useMemo(() => (technical ? raw : friendlyLines(raw)), [raw, technical]);
    return { raw, lines, trimmed: log.trimmed, connection };
}

function LoadedDeployment({ page, appPage }: { page: Page; appPage: AppPage }) {
    const { app, role } = appPage;
    const history = useDeploymentHistory(app.id);
    const entry = useLiveEntry(page, history.deployments);
    const active = ACTIVE.has(entry.status);
    const builds = isGitSource(app.sourceType);
    const { state, phase, strip, timeOfDay } = useStrip(page, entry, builds);
    useAnnouncedPhase(app.name, phase);
    const [technical, setTechnical] = useState(false);
    const { raw, lines, trimmed, connection } = useDeploymentLog(entry.deploymentId, technical);
    const [search, setSearch] = useState("");
    const logRef = useRef<HTMLDivElement>(null);

    const title = deploymentTitle(entry, app);
    const sourceId = deploymentSourceId(entry);
    const crumbs = [...CRUMBS, { name: `${app.name} · ${sourceId ?? title}` }];
    const related = relatedDeployments(entry.status, page);
    const failure = failureSummary(entry, Boolean(related.serving));

    return (
        <>
            <BreadcrumbSetter items={crumbs} />
            <header className="dhead">
                <span className="mark lg" aria-hidden="true">
                    <NodeMark app={app} />
                </span>
                <div className="grow">
                    <div className="kicker">
                        <b>{app.name}</b>
                        <span>
                            {page.app.projectName} · {page.app.environmentName}
                        </span>
                        <span className="sep-dot" aria-hidden="true" />
                        <StatusWord tone={state.tone} text={state.text} />
                    </div>
                    <h1 title={title}>{title}</h1>
                    <FactsLine app={app} item={entry} timeOfDay={timeOfDay} />
                </div>
                <HeadActionButtons
                    app={app}
                    canWrite={role === RolePermissionEnum.READWRITE}
                    item={entry}
                    page={page}
                    history={history}
                    technical={technical}
                    onTechnical={setTechnical}
                />
            </header>
            {failure && (
                <FailureLine
                    what={failure.what}
                    next={failure.technical?.split("\n")[0]}
                    logRef={logRef}
                    canShow={lines.some(({ level }) => level === "error")}
                    onClearSearch={() => setSearch("")}
                />
            )}
            <Steps steps={strip} />
            <div className="dbody">
                <DeploymentLog
                    title={builds && !entry.reusedImage ? "Build and deploy log" : "Deploy log"}
                    lines={lines}
                    raw={raw}
                    trimmed={trimmed}
                    connection={connection}
                    active={active}
                    fileName={`${app.name}-${sourceId ?? entry.deploymentId}`}
                    logRef={logRef}
                    search={search}
                    onSearch={setSearch}
                />
                <aside className="side" aria-labelledby="deployment-details-title">
                    <h2 id="deployment-details-title">Details</h2>
                    <Details page={page} app={app} item={entry} builds={builds} related={related} />
                </aside>
            </div>
        </>
    );
}

const TONE_CLASS = { warn: "text-warn-text", danger: "text-danger-text", ok: "text-ok-text", muted: "" } as const;

/** Where the Deployment is, beside its App's name: a loader while it runs, a cross for a failure, a dot once live. */
function StatusWord({ tone, text }: { tone: keyof typeof TONE_CLASS; text: string }) {
    return (
        <span className={cn("status", TONE_CLASS[tone])}>
            {tone === "warn" && <Loader />}
            {tone === "danger" && <Failed aria-hidden="true" />}
            {tone === "ok" && <span className="dot ok live" aria-hidden="true" />}
            <span className="tabular-nums">{text}</span>
        </span>
    );
}

/** The commit (or image) it shipped, the branch, who started it and how, and when. */
function FactsLine({
    app,
    item,
    timeOfDay,
}: {
    app: AppExtendedModel;
    item: DeploymentInfoModel;
    timeOfDay: (at: Date) => string;
}) {
    const branch = isGitSource(app.sourceType) ? app.gitBranch : undefined;
    const origin = deploymentOrigin({ trigger: item.trigger }, branch);
    return (
        <div className="facts-line">
            <SourceFact app={app} item={item} />
            {branch && (
                <span>
                    <Branch className="i" aria-hidden="true" />
                    <span className="mono" title={branch}>
                        {branch}
                    </span>
                </span>
            )}
            {item.triggeredBy && (
                <span>
                    <Avatar name={item.triggeredBy} size="sm" />
                    {item.triggeredBy}
                </span>
            )}
            {origin && (
                <span>
                    <TriggerIcon trigger={item.trigger} />
                    {origin}
                </span>
            )}
            <span>
                <Clock className="i" aria-hidden="true" />
                <RelativeTime at={item.createdAt} lead={`${timeOfDay(new Date(item.createdAt))} ·`} />
            </span>
        </div>
    );
}

/** The short commit, linked to GitHub where it lives there, or the image an image Deployment ran; each copies. */
function SourceFact({ app, item }: { app: AppExtendedModel; item: DeploymentInfoModel }) {
    if (item.gitCommit) {
        const short = item.gitCommit.slice(0, 7);
        const url = gitCommitUrl(app, item.gitCommit);
        return (
            <span>
                <Commit className="i" aria-hidden="true" />
                {url ? (
                    <a className="mono sha" href={url} target="_blank" rel="noreferrer" title="View commit on GitHub">
                        {short}
                        <External className="i" aria-hidden="true" />
                    </a>
                ) : (
                    <span className="mono">{short}</span>
                )}
                <CopyIconButton value={item.gitCommit} what="Commit SHA" />
            </span>
        );
    }
    if (!item.image) return null;
    const digest = deploymentSourceId(item);
    return (
        <span>
            <ProductIcon.containerImage className="i" aria-hidden="true" />
            <span className="mono" title={item.image}>
                {digest ?? item.image}
            </span>
            <CopyIconButton value={item.image} what="Image" />
        </span>
    );
}

function CopyIconButton({ value, what }: { value: string; what: string }) {
    return (
        <Tooltip>
            <TooltipTrigger asChild>
                <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label={`Copy ${what.toLowerCase()}`}
                    onClick={() => void copyText(value, what)}
                >
                    <Copy aria-hidden="true" />
                </Button>
            </TooltipTrigger>
            <TooltipContent>Copy {what.toLowerCase()}</TooltipContent>
        </Tooltip>
    );
}

/**
 * What can be done from here, by where the Deployment is: cancel one under way; after a failure, see what still serves
 * and deploy again; roll the live one back to the one before it; bring back one since replaced. The menu copies and
 * links the rest.
 */
function HeadActionButtons({
    app,
    canWrite,
    item,
    page,
    history,
    technical,
    onTechnical,
}: {
    app: AppExtendedModel;
    canWrite: boolean;
    item: DeploymentInfoModel;
    page: Page;
    history: ReturnType<typeof useDeploymentHistory>;
    technical: boolean;
    onTechnical: (technical: boolean) => void;
}) {
    const cancel = useCancelDeployment();
    const redeploy = useAppDeploy(app);
    const rollBack = useRollBack(app, history.refresh, history.deployments, deploymentPath);
    const buttons = headButtons(item, {
        canWrite,
        canRedeploy: Boolean(redeploy),
        serving: page.serving,
        previous: page.previous,
        history: history.deployments,
    });
    const back = buttons.rollBack;

    return (
        <div className="actions">
            {buttons.cancel && (
                <Button variant="outline" onClick={() => void cancel(app.id, item)}>
                    Cancel
                </Button>
            )}
            {buttons.view && (
                <Button asChild variant="outline">
                    <Link
                        href={deploymentPath(buttons.view.to.deploymentId)}
                        title={`${shortId(buttons.view.to)}, serving now`}
                    >
                        {buttons.view.label}
                    </Link>
                </Button>
            )}
            {redeploy && buttons.redeploy && (
                <Button variant={buttons.redeploy} onClick={redeploy.run}>
                    <Redeploy aria-hidden="true" /> Redeploy
                </Button>
            )}
            {back && (
                <Button
                    disabled={Boolean(back.unavailable)}
                    title={
                        back.unavailable ??
                        (back.before ? `Back to ${shortId(back.to)}, the Deployment before this` : undefined)
                    }
                    onClick={Actions.handler(() => rollBack(back.to))}
                >
                    <RollBack aria-hidden="true" /> {back.label}
                </Button>
            )}
            <MoreMenu app={app} item={item} page={page} technical={technical} onTechnical={onTechnical} />
        </div>
    );
}

function MoreMenu({
    app,
    item,
    page,
    technical,
    onTechnical,
}: {
    app: AppExtendedModel;
    item: DeploymentInfoModel;
    page: Page;
    technical: boolean;
    onTechnical: (technical: boolean) => void;
}) {
    const commitUrl = item.gitCommit ? gitCommitUrl(app, item.gitCommit) : undefined;
    const command = cliLogsCommand({
        id: item.deploymentId,
        appName: page.app.name,
        projectName: page.app.projectName,
        environmentName: page.app.environmentName,
    });
    return (
        <DropdownMenu modal={false}>
            <DropdownMenuTrigger asChild>
                <Button variant="outline" size="icon" aria-label="More">
                    <More aria-hidden="true" />
                </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-60">
                {item.gitCommit && (
                    <DropdownMenuItem onSelect={() => void copyText(item.gitCommit ?? "", "Commit SHA")}>
                        <Copy /> Copy commit SHA
                    </DropdownMenuItem>
                )}
                {item.image && (
                    <DropdownMenuItem onSelect={() => void copyText(item.image ?? "", "Image")}>
                        <Copy /> Copy image
                    </DropdownMenuItem>
                )}
                {commitUrl && (
                    <DropdownMenuItem asChild>
                        <a href={commitUrl} target="_blank" rel="noreferrer">
                            <GitHub /> View commit on GitHub
                        </a>
                    </DropdownMenuItem>
                )}
                <DropdownMenuItem asChild>
                    <Link href={appPath({ ...page.app, appId: page.app.id })}>
                        <Canvas /> Open App on canvas
                    </Link>
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => void copyText(item.deploymentId, "Deployment ID")}>
                    <Copy /> Copy deployment ID
                </DropdownMenuItem>
                <DropdownMenuCheckboxItem checked={technical} onCheckedChange={(checked) => onTechnical(checked)}>
                    Show technical details
                </DropdownMenuCheckboxItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem onSelect={() => void copyText(command, "CLI command")}>
                    <Terminal /> Copy CLI command
                </DropdownMenuItem>
            </DropdownMenuContent>
        </DropdownMenu>
    );
}

/**
 * Why it failed and what still serves, with a jump to the first line of the log that says so. The jump clears a search
 * first, which could hide that line.
 */
function FailureLine({
    what,
    next,
    logRef,
    canShow,
    onClearSearch,
}: {
    what: string;
    next?: string;
    logRef: RefObject<HTMLDivElement | null>;
    canShow: boolean;
    onClearSearch: () => void;
}) {
    const showFailures = () => {
        flushSync(onClearSearch);
        const log = logRef.current;
        const line = log?.querySelector<HTMLElement>(".log.err");
        if (!log || !line) return;
        // A long log jumps at once: a smooth scroll through thousands of lines takes seconds.
        log.scrollTop += line.getBoundingClientRect().top - log.getBoundingClientRect().top - log.clientHeight / 2;
    };
    return (
        <div className="list-group why" role="alert">
            <div className="attn-row">
                <Failed className="text-danger-text" aria-hidden="true" />
                <div className="min-w-0">
                    <div className="what" title={what}>
                        {what}
                    </div>
                    {next && (
                        <div className="next" title={next}>
                            {next}
                        </div>
                    )}
                </div>
                {canShow && (
                    <div className="end">
                        <Button variant="outline" size="sm" onClick={showFailures}>
                            Show failures
                        </Button>
                    </div>
                )}
            </div>
        </div>
    );
}

const STEP_CLASS: Record<PageStep["state"], string> = {
    done: "done",
    current: "running",
    failed: "failed",
    cancelled: "skipped",
    todo: "pending",
};

/** Queued, Build, Deploy, Live on one line, joined by a hairline that turns green as each finishes. */
function Steps({ steps }: { steps: PageStep[] }) {
    return (
        <ol className="list-group pipe" data-steps={steps.length} aria-label="Steps">
            {steps.map((step) => (
                <li
                    key={step.id}
                    className={cn("step", STEP_CLASS[step.state])}
                    aria-current={step.state === "current" || step.state === "failed" ? "step" : undefined}
                >
                    <span className="top">
                        <StepGlyph state={step.state} />
                        <span className="name">{step.label}</span>
                    </span>
                    <span className="sub" title={step.note}>
                        {step.sub || "\u00a0"}
                    </span>
                    {step.state === "current" && (
                        <span className="run-bar" aria-hidden="true">
                            <span />
                        </span>
                    )}
                    <span className="line" aria-hidden="true" />
                </li>
            ))}
        </ol>
    );
}

function StepGlyph({ state }: { state: PageStep["state"] }) {
    if (state === "done") return <Done className="text-ok-text" role="img" aria-label="Done" />;
    if (state === "failed") return <Failed className="text-danger-text" role="img" aria-label="Failed" />;
    if (state === "cancelled") return <Stopped className="text-ink-3" role="img" aria-label="Cancelled" />;
    if (state === "current") return <Loader label="In progress" />;
    return <span className="pend" role="img" aria-label="Not started" />;
}

/** A link to another Deployment by its short commit or digest, with when it was requested on hover. */
function DeploymentLink({ deployment }: { deployment: Other }) {
    const { formatDateTime } = useDateFormat();
    return (
        <Link
            className="link font-mono"
            href={deploymentPath(deployment.deploymentId)}
            title={`Requested ${formatDateTime(deployment.createdAt)}`}
        >
            {shortId(deployment)}
        </Link>
    );
}

/** Its Replicas on each Server: green once ready, a loader while one still starts. */
function ReplicaChips({ replicas }: { replicas: Page["replicas"] }) {
    return (
        <span className="reps">
            {replicas.map(({ server, replicas: count, ready }) => (
                <span key={server} className={cn("rep", ready >= count && "ok")}>
                    {ready < count && <Loader size="sm" label={`Starting, ${ready} of ${count} ready`} />}
                    {server}
                    {count > 1 && ` ${count}`}
                </span>
            ))}
        </span>
    );
}

/**
 * What it runs and where, as facts: its Replicas, Environment and build, how long it took, and the Deployments it
 * replaced or that serve instead; the image and settings file where it has them.
 */
function Details({
    page,
    app,
    item,
    builds,
    related,
}: {
    page: Page;
    app: AppExtendedModel;
    item: DeploymentInfoModel;
    builds: boolean;
    related: ReturnType<typeof relatedDeployments>;
}) {
    const took = tookSeconds(page.times);
    const method = buildMethodFact(item, builds);
    const failed = item.status === "ERROR";
    return (
        <dl className="facts">
            {(item.image || failed) && (
                <Fact label="Image">
                    {item.image ? (
                        <span className="font-mono truncate" title={item.image}>
                            {item.image}
                        </span>
                    ) : (
                        <span className="text-ink-3">Not built</span>
                    )}
                </Fact>
            )}
            {related.serving && (
                <Fact label="Serving now">
                    <DeploymentLink deployment={related.serving} />
                </Fact>
            )}
            {page.replicas.length > 0 && (
                <Fact label="Replicas" hint="Replicas per Server">
                    <ReplicaChips replicas={page.replicas} />
                </Fact>
            )}
            <Fact label="Environment">
                <Link className="link" href={environmentPath(page.app)}>
                    {page.app.projectName} · {page.app.environmentName}
                </Link>
            </Fact>
            {method && <Fact label="Build method">{method}</Fact>}
            {took !== undefined && (
                <Fact label="Took">
                    <span className="tabular-nums">{formatDuration(took)}</span>
                </Fact>
            )}
            {related.replaces && (
                <Fact label={related.replaces.word}>
                    <DeploymentLink deployment={related.replaces.deployment} />
                </Fact>
            )}
            {item.vault && (
                <Fact label="Zeeli Vault">
                    Version {item.vault.version} · {item.vault.environmentName}
                </Fact>
            )}
            <FileSourceFact appId={app.id} deploymentId={item.deploymentId} />
        </dl>
    );
}

function Fact({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
    return (
        <>
            <dt title={hint}>{label}</dt>
            <dd>{children}</dd>
        </>
    );
}

/** For an App a fastploy.yaml declares: the file its settings came from, at the commit that applied them. */
function FileSourceFact({ appId, deploymentId }: { appId: string; deploymentId: string }) {
    const { data: source } = useApiQuery(appContracts.getDeploymentFileSource, { params: { appId, deploymentId } });
    if (!source) return null;
    const where = source.commit ? `${source.path} at ${source.commit.slice(0, 7)}` : source.path;
    return (
        <Fact label="Settings from">
            {source.url ? (
                <a className="link font-mono truncate" href={source.url} target="_blank" rel="noreferrer" title={where}>
                    {where}
                </a>
            ) : (
                <span className="font-mono truncate">{where}</span>
            )}
        </Fact>
    );
}
