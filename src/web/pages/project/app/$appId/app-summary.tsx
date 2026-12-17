import { IconAlertTriangleFilled, IconGitPullRequest, IconInfoCircleFilled } from "@tabler/icons-react";
import { useQueryClient } from "@tanstack/react-query";
import { Fragment, type ReactNode, useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import type { ZeeliVaultLinkViewModel } from "@/shared/model/zeeli-vault.model";
import { type AppRef, appPath } from "@/shared/utils/dashboard-paths.utils";
import { Button } from "@/web/components/ui/button";
import { Link } from "@/web/components/ui/link";
import { StatusBadge } from "@/web/components/ui/status-badge";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/web/components/ui/tooltip";
import { useCanvasPanel } from "@/web/lib/states/canvas-panel.context";
import { useAppStatus } from "@/web/lib/states/zustand.states";
import { cn } from "@/web/lib/utils/utils";
import {
    alertForTab,
    primaryDomain,
    type RunningCommit,
    resourceLabel,
    type SummaryAlert,
    sourceLabel,
    summaryAlert,
} from "./app-summary.utils";
import { FileChip } from "./managed-by-file";
import { ACTIVE } from "./overview/deployments.utils";

/**
 * The line under an App's name, shared by the canvas panel and the App page: where it answers, what it
 * runs, what it reserves, where it comes from, and the one thing that needs attention.
 */
export default function AppSummary({
    app,
    vaultLink,
    undeployed,
    needsBuild,
    runningCommit,
    tab,
    onOpenTab,
    previewSource,
}: {
    app: AppExtendedModel;
    /** A preview's App, which the meta line links to. */
    previewSource?: AppRef | null;
    vaultLink: ZeeliVaultLinkViewModel | null;
    /** Saved changes the App's running Deployment does not have yet. */
    undeployed?: string[];
    /** Whether deploying them builds the App. */
    needsBuild?: boolean;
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
        }),
        tab,
    );
    // On the App page the line sits under the page title, closer than the page's own rhythm.
    const onPage = !useCanvasPanel();
    return (
        <div className={cn("space-y-3", onPage && "-mt-3")}>
            <MetaRow app={app} runningCommit={runningCommit} previewSource={previewSource} inPanel={!onPage} />
            {alert && <AlertLine alert={alert} onOpenTab={onOpenTab} />}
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
    inPanel,
}: {
    app: AppExtendedModel;
    runningCommit?: RunningCommit;
    previewSource?: AppRef | null;
    /** In the canvas panel the line sits under the App's name, as the panel header's second line. */
    inPanel: boolean;
}) {
    const domain = primaryDomain(app);
    const source = sourceLabel(app, runningCommit);
    const resources = resourceLabel(app);
    const items: [key: string, node: ReactNode][] = [];
    if (domain)
        items.push([
            "domain",
            <a
                key="domain"
                href={domain.href}
                target="_blank"
                rel="noopener noreferrer"
                className="font-mono transition-colors duration-fast hover:text-foreground hover:underline"
            >
                {domain.label} ↗
            </a>,
        ]);
    if (source)
        items.push(["source", <SourceText key="source" app={app} label={source} runningCommit={runningCommit} />]);
    if (resources)
        items.push([
            "resources",
            <span key="resources" className="font-mono tabular-nums">
                {resources}
            </span>,
        ]);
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
                    <span className="min-w-0 truncate">{node}</span>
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

/** What the App runs, linked to the running Deployment's commit where its repository's host has a page for it. */
function SourceText({
    app,
    label,
    runningCommit,
}: {
    app: AppExtendedModel;
    label: string;
    runningCommit?: RunningCommit;
}) {
    if (!runningCommit?.url)
        return (
            <span className="font-mono" title={imageReference(app) ?? runningCommit?.hash}>
                {label}
            </span>
        );
    return (
        <a
            href={runningCommit.url}
            target="_blank"
            rel="noopener noreferrer"
            title={`The running Deployment's commit ${runningCommit.hash}`}
            className="font-mono transition-colors duration-fast hover:text-foreground hover:underline"
        >
            {label} ↗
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
