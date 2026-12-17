import {
    IconAlertTriangleFilled,
    IconArrowUpRight,
    IconBrandGithubFilled,
    IconGitBranch,
    IconGitPullRequest,
    IconInfoCircleFilled,
    IconLockFilled,
} from "@tabler/icons-react";
import { useQueryClient } from "@tanstack/react-query";
import { Fragment, type ReactNode, useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import type { ZeeliVaultLinkViewModel } from "@/shared/model/zeeli-vault.model";
import { type AppRef, appPath } from "@/shared/utils/dashboard-paths.utils";
import { referenceName, referenceVariable } from "@/shared/utils/reference-variable.utils";
import { ResourceNameUtils } from "@/shared/utils/resource-name.utils";
import { ProductIcon } from "@/web/components/custom/product-icons";
import { Button } from "@/web/components/ui/button";
import { Link } from "@/web/components/ui/link";
import { StatusBadge } from "@/web/components/ui/status-badge";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/web/components/ui/tooltip";
import { useCanvasPanel } from "@/web/lib/states/canvas-panel.context";
import { useAppStatus } from "@/web/lib/states/zustand.states";
import { cn } from "@/web/lib/utils/utils";
import { appSource, volumeLabel } from "@/web/pages/project/$projectId/canvas-node.utils";
import {
    alertForTab,
    imageLabel,
    primaryDomain,
    type RunningCommit,
    type SummaryAlert,
    summaryAlert,
} from "./app-summary.utils";
import { FileChip } from "./managed-by-file";
import { ACTIVE } from "./overview/deployments.utils";

/**
 * The line under an App's name, shared by the canvas panel and the App page: where it answers, where it comes from
 * and the Deployment it runs, or a database's private domain, engine and Volume; then the one thing that needs
 * attention.
 */
export default function AppSummary({
    app,
    vaultLink,
    undeployed,
    needsBuild,
    problem,
    runningCommit,
    tab,
    onOpenTab,
    previewSource,
    serviceName,
}: {
    app: AppExtendedModel;
    /** The service name a fastploy.yaml gives the App, which is its private domain. */
    serviceName?: string;
    /** A preview's App, which the meta line links to. */
    previewSource?: AppRef | null;
    vaultLink: ZeeliVaultLinkViewModel | null;
    /** Saved changes the App's running Deployment does not have yet. */
    undeployed?: string[];
    /** Whether deploying them builds the App. */
    needsBuild?: boolean;
    /** Why a deploy would stop, as the canvas says under "Can't deploy". */
    problem?: string;
    /** The commit the running Deployment was built from, for a Git App. */
    runningCommit?: RunningCommit;
    tab: string;
    onOpenTab: (tab: string, section?: string) => void;
}) {
    const status = useAppStatus((state) => state.appStatus.get(app.id)?.deploymentStatus);
    const deploying = status !== undefined && ACTIVE.has(status);
    useRefreshAfterDeploy(app.id, deploying);
    // The deploy under way applies the saved changes, so while it runs they are not "not deployed".
    const alert = alertForTab(
        summaryAlert({
            app,
            failed: status === "ERROR",
            vaultLink,
            undeployed: deploying ? undefined : undeployed,
            needsBuild,
            problem,
        }),
        tab,
    );
    // On the App page the line sits under the page title, closer than the page's own rhythm.
    const onPage = !useCanvasPanel();
    const meta = (
        <MetaRow
            app={app}
            runningCommit={runningCommit}
            previewSource={previewSource}
            serviceName={serviceName}
            inPanel={!onPage}
        />
    );
    const line = alert && <AlertLine alert={alert} onOpenTab={onOpenTab} />;
    // In the panel the meta line moves to the head, so nothing stays here to open a gap above the tabs.
    if (!onPage)
        return (
            <>
                {meta}
                {line}
            </>
        );
    return (
        <div className="-mt-3 space-y-3">
            {meta}
            {line}
        </div>
    );
}

/**
 * Saved changes are compared on the server with what the App runs, so they are read again when a deploy ends,
 * wherever it started: the dashboard, the CLI, a push, Zeeli Vault or another tab.
 */
function useRefreshAfterDeploy(appId: string, deploying: boolean) {
    const queryClient = useQueryClient();
    const wasDeploying = useRef(deploying);
    useEffect(() => {
        if (wasDeploying.current && !deploying)
            void queryClient.invalidateQueries({ queryKey: ["app", "apps", appId] });
        wasDeploying.current = deploying;
    }, [appId, deploying, queryClient]);
}

/** The whole image reference behind the short one the header shows, for an image App or a database. */
const imageReference = (app: AppExtendedModel) =>
    (app.appType !== "APP" || app.sourceType === "CONTAINER") && app.containerImageSource
        ? app.containerImageSource
        : undefined;

function MetaRow({
    app,
    runningCommit,
    previewSource,
    serviceName,
    inPanel,
}: {
    app: AppExtendedModel;
    runningCommit?: RunningCommit;
    previewSource?: AppRef | null;
    serviceName?: string;
    /** In the canvas panel the line sits under the App's name, as the panel header's second line. */
    inPanel: boolean;
}) {
    const items = app.appType === "APP" ? appItems(app, runningCommit) : databaseItems(app, serviceName);
    const head = useCanvasPanel()?.head;
    const row = (
        <div
            className={cn(
                inPanel
                    ? "sp-sub"
                    : "flex min-w-0 flex-wrap items-center gap-x-2 gap-y-2 text-copy-13 text-muted-foreground",
            )}
        >
            {items.map(([key, node], index) => (
                <Fragment key={key}>
                    {index > 0 && !inPanel && <span aria-hidden="true">·</span>}
                    {node}
                </Fragment>
            ))}
            <span className={cn("flex flex-wrap items-center gap-2", items.length > 0 && "md:ml-1")}>
                <FileChip />
                <PreviewChip app={app} source={previewSource} />
            </span>
        </div>
    );
    // In the panel the line is the head's second line, so it stays with the name while the tabs scroll.
    return inPanel && head ? createPortal(row, head) : row;
}

type MetaItem = [key: string, node: ReactNode];

/** Where an App answers, or that it is private; its repository and branch or its image; its live commit. */
function appItems(app: AppExtendedModel, runningCommit?: RunningCommit): MetaItem[] {
    const domain = primaryDomain(app);
    const items: MetaItem[] = [
        domain
            ? [
                  "domain",
                  <a
                      key="domain"
                      href={domain.href}
                      target="_blank"
                      rel="noopener noreferrer"
                      title="Open in a new tab"
                      className="transition-colors duration-fast"
                  >
                      <ProductIcon.domain aria-hidden="true" />
                      <span className="truncate">{domain.label}</span>
                      <IconArrowUpRight aria-hidden="true" />
                  </a>,
              ]
            : [
                  "private",
                  <span key="private">
                      <IconLockFilled aria-hidden="true" />
                      Private
                  </span>,
              ],
    ];
    const source = appSource(app);
    if (source.kind === "github" || source.kind === "git") {
        const [repository] = source.text.split(" · ");
        const branch = runningCommit?.branch ?? app.gitBranch;
        items.push([
            "source",
            <span key="source" className="text-ink-2">
                {source.kind === "github" ? (
                    <IconBrandGithubFilled aria-hidden="true" />
                ) : (
                    <IconGitBranch aria-hidden="true" />
                )}
                <span className="truncate">{repository}</span>
                {branch && <span className="text-muted-foreground">· {branch}</span>}
            </span>,
        ]);
    } else {
        const label = imageLabel(app);
        items.push([
            "source",
            <span key="source" className="font-mono" title={imageReference(app)}>
                <ProductIcon.containerImage aria-hidden="true" />
                <span className="truncate">{label ?? source.text}</span>
            </span>,
        ]);
    }
    if (runningCommit) items.push(["commit", <LiveCommit key="commit" commit={runningCommit} />]);
    return items;
}

/** A database's private domain, which its header names since it has no domain; its engine and version; its Volume. */
function databaseItems(app: AppExtendedModel, serviceName?: string): MetaItem[] {
    const domain = serviceName ?? ResourceNameUtils.toPrivateDomain(app.id);
    return [
        [
            "private",
            <Tooltip key="private" delayDuration={200}>
                <TooltipTrigger asChild>
                    <span className="truncate font-mono">{domain}</span>
                </TooltipTrigger>
                <TooltipContent>
                    Private domain
                    <span className="tip-sub">
                        Apps in this Environment reach it here, or with {referenceVariable(referenceName(app), "HOST")}
                    </span>
                </TooltipContent>
            </Tooltip>,
        ],
        ["engine", <span key="engine">{appSource(app).text}</span>],
        ...app.appVolumes.map(
            (volume): MetaItem => [
                `volume-${volume.id}`,
                <span key={volume.id}>
                    <ProductIcon.volume aria-hidden="true" />
                    <span className="truncate">{volumeLabel(volume)}</span>
                </span>,
            ],
        ),
    ];
}

/** The live Deployment's commit, linked to its page where the repository's host has one. */
function LiveCommit({ commit }: { commit: RunningCommit }) {
    const hash = commit.hash.slice(0, 7);
    const title = `The live Deployment's commit ${commit.hash}`;
    if (!commit.url)
        return (
            <span className="font-mono" title={title}>
                {hash}
            </span>
        );
    return (
        <a href={commit.url} target="_blank" rel="noopener noreferrer" title={title} className="font-mono">
            {hash}
        </a>
    );
}

function PreviewChip({ app, source }: { app: AppExtendedModel; source?: AppRef | null }) {
    if (!source) return null;
    return (
        <Tooltip delayDuration={200}>
            <TooltipTrigger asChild>
                <Link href={appPath(source)} className="rounded-chip outline-none focus-visible:focus-ring">
                    <StatusBadge tone="info" icon={<IconGitPullRequest />}>
                        Preview · PR #{app.previewPullRequest}
                    </StatusBadge>
                </Link>
            </TooltipTrigger>
            <TooltipContent>Deleted when the pull request closes.</TooltipContent>
        </Tooltip>
    );
}

const ALERT_TONES: Record<SummaryAlert["tone"], string> = {
    destructive: "border-danger/30 bg-danger/5 [&>svg]:text-danger",
    warning: "border-warning/30 bg-warning/5 [&>svg]:text-warning",
    default: "bg-surface-hover [&>svg]:text-muted-foreground",
};

function AlertLine({ alert, onOpenTab }: { alert: SummaryAlert; onOpenTab: (tab: string, section?: string) => void }) {
    return (
        <div
            role={alert.tone === "default" ? "status" : "alert"}
            className={cn("flex min-h-10 items-center gap-3 rounded-lg border px-3 py-2", ALERT_TONES[alert.tone])}
        >
            {alert.tone === "default" ? (
                <IconInfoCircleFilled aria-hidden="true" className="size-4 shrink-0" />
            ) : (
                <IconAlertTriangleFilled aria-hidden="true" className="size-4 shrink-0" />
            )}
            <p className="min-w-0 flex-1 text-copy-13">{alert.text}</p>
            {alert.action && (
                <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => alert.action && onOpenTab(alert.action.tab, alert.action.section)}
                >
                    {alert.action.label}
                </Button>
            )}
        </div>
    );
}
