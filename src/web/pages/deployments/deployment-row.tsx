import {
    IconArrowBackUp,
    IconBoltFilled,
    IconBrandGithubFilled,
    IconCheck,
    IconCircleCheckFilled,
    IconCircleXFilled,
    IconCopyFilled,
    IconDotsFilled,
    IconFileCodeFilled,
    IconFileTextFilled,
    IconLockFilled,
    IconPlayerStopFilled,
    IconRefresh,
    IconSettingsFilled,
    IconSitemapFilled,
    IconTerminal2Filled,
    IconWebhook,
} from "@tabler/icons-react";
import { type ComponentType, memo, useRef, useState } from "react";
import type { DeploymentRow as DeploymentRecord } from "@/shared/contracts/app/deployments";
import { formatClock, formatDuration } from "@/shared/format/date";
import { environmentLabel } from "@/shared/format/environment";
import type { ImageCopy } from "@/shared/model/deployment-info.model";
import { describeStatus } from "@/shared/status/registry";
import { appPath, deploymentPath } from "@/shared/utils/dashboard-paths.utils";
import { imageDeploymentSource } from "@/shared/utils/image-reference.utils";
import { ProductIcon } from "@/web/components/custom/product-icons";
import { RelativeTime } from "@/web/components/custom/relative-time";
import { Avatar } from "@/web/components/ui/avatar";
import { Button } from "@/web/components/ui/button";
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuSeparator,
    DropdownMenuTrigger,
} from "@/web/components/ui/dropdown-menu";
import { Link } from "@/web/components/ui/link";
import { LIST_ROW_LINK } from "@/web/components/ui/list-row";
import { Loader } from "@/web/components/ui/loader";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/web/components/ui/tooltip";
import { useElapsedSeconds } from "@/web/lib/hooks/use-elapsed-seconds";
import { Actions } from "@/web/lib/utils/actions.utils";
import { shortImageLabel } from "@/web/lib/utils/app-source.utils";
import { cn } from "@/web/lib/utils/utils";
import { deployStep, deploySteps, stoppedAt } from "./deployment-history.utils";
import { cliLogsCommand, copyText, type DeploymentCommands } from "./deployment-row-actions";

/** A Deployment as its row shows it: what started it, and whether someone asked to rebuild. */
export type DeploymentListRow = DeploymentRecord & {
    /** What started it, such as "Push to main"; the avatar beside it says who. */
    origin?: string;
    /** Someone asked to build it again rather than reuse an image of the same commit. */
    rebuild: boolean;
};

/** What a Deployment shipped: the commit's first line and short SHA, or the image and its short digest. */
function shipped(row: DeploymentListRow) {
    if (row.image) {
        const { tag, digest } = imageDeploymentSource(row.image, row.imageDigest);
        return {
            title: shortImageLabel(row.image),
            whole: row.image,
            source: digest ?? tag,
            sourceTitle: digest ? "Image digest" : "Image",
            copy: row.image,
            copied: "Image",
        };
    }
    const message = row.gitCommitMessage?.trim().split("\n")[0] || undefined;
    return {
        title: message,
        whole: message,
        source: row.gitCommitHash?.slice(0, 7),
        sourceTitle: row.gitCommitHash ?? undefined,
        copy: row.gitCommitHash ?? undefined,
        copied: "Commit SHA",
    };
}

/** Why a Deployment ended without going live, in one line: where it stopped and the error's first line. */
function whyLine(row: DeploymentListRow) {
    const error = row.errorMessage?.trim().split("\n")[0];
    if (row.status === "ERROR") return `${stoppedAt(row.failedStage)}${error ? ` ${error}` : ""}`;
    if (row.status === "CANCELLED") return error;
    return undefined;
}

/** A Deployment's state as the row's glyph: its word for the screen reader, and in a tooltip for the pointer. */
function Glyph({ status }: { status: string }) {
    const { label, busy } = describeStatus("deployment", status);
    const glyph = busy ? (
        <Loader />
    ) : status === "APPLIED" ? (
        <IconCircleCheckFilled className="size-4 text-ok-text" aria-hidden />
    ) : status === "ERROR" ? (
        <IconCircleXFilled className="size-4 text-danger-text" aria-hidden />
    ) : status === "CANCELLED" ? (
        <IconPlayerStopFilled className="size-3.5 text-ink-4" aria-hidden />
    ) : (
        <IconCircleCheckFilled className="size-4 text-ink-4" aria-hidden />
    );
    return (
        <Tooltip>
            <TooltipTrigger asChild>
                <span className="glyph relative z-raised">
                    {glyph}
                    <span className="sr-only">{label}</span>
                </span>
            </TooltipTrigger>
            <TooltipContent>{label}</TooltipContent>
        </Tooltip>
    );
}

const TRIGGER_ICONS: Record<string, ComponentType<{ className?: string; "aria-hidden"?: boolean }>> = {
    push: IconBrandGithubFilled,
    deploy: ProductIcon.deployment,
    redeploy: IconRefresh,
    rollback: IconArrowBackUp,
    cancel: IconArrowBackUp,
    cli: IconTerminal2Filled,
    api: IconBoltFilled,
    "deploy-hook": IconWebhook,
    file: IconFileCodeFilled,
    vault: IconLockFilled,
    settings: IconSettingsFilled,
};

/** What started it, such as "Push to main"; a requested rebuild says so. */
const originText = (row: DeploymentListRow) => [row.origin, row.rebuild && "Rebuild"].filter(Boolean).join(" · ");

/**
 * What started it, after its icon: its own column on wide pages, and a line under the change where that column folds
 * away (`trig-line`), so it stays in sight wherever the row has room.
 */
function Trigger({ row, className = "trig" }: { row: DeploymentListRow; className?: string }) {
    const text = originText(row);
    if (!text) return <span className={className} />;
    const Icon = TRIGGER_ICONS[row.trigger] ?? ProductIcon.deployment;
    return (
        <span className={className} title={text}>
            <Icon aria-hidden />
            <span className="truncate">{text}</span>
        </span>
    );
}

/** Who started it, as their face, empty where nobody did: what started it says so beside it. Its tooltip names them and what started it, and so does the screen reader. */
function Who({ row }: { row: DeploymentListRow }) {
    if (!row.triggeredBy) return <span className="who" />;
    const said = [row.triggeredBy, originText(row)].filter(Boolean).join(" · ");
    return (
        <Tooltip>
            <TooltipTrigger asChild>
                <span className="who relative z-raised">
                    <Avatar name={row.triggeredBy} size="sm" />
                    <span className="sr-only">{said}</span>
                </span>
            </TooltipTrigger>
            <TooltipContent>{said}</TooltipContent>
        </Tooltip>
    );
}

/** Where a Deployment under way is: the steps it passed, the one it is in, the ones to come; its clock is its Duration. */
function Steps({ at, imageCopy }: { at: number; imageCopy: ImageCopy | null }) {
    return (
        <ol aria-label="Progress" className="dep-steps">
            {deploySteps(imageCopy).map((step, index) => (
                <li
                    key={step}
                    aria-current={index === at ? "step" : undefined}
                    className={cn(index < at && "done", index === at && "now")}
                >
                    {index < at && <IconCheck aria-hidden />}
                    {step}
                </li>
            ))}
        </ol>
    );
}

/**
 * How long it took, as the App panel's history says it: the running clock in the warning colour while it deploys,
 * else how long its Build took, or nothing for a Deployment that built nothing.
 */
function Duration({ row, busy }: { row: DeploymentListRow; busy: boolean }) {
    const elapsed = useElapsedSeconds(busy ? row.createdAt : undefined);
    if (busy) return <span className="dur live">{elapsed === undefined ? "" : formatClock(elapsed)}</span>;
    const built = row.buildSeconds === null ? "" : formatDuration(row.buildSeconds);
    return (
        <span className="dur" title={built ? `Built in ${built}` : undefined}>
            {built}
        </span>
    );
}

type RowState = {
    row: DeploymentListRow;
    /** The person may deploy this App. */
    canDeploy: boolean;
    /** Another Deployment of this App is under way, so a Redeploy would replace it. */
    deploying: boolean;
    commands: DeploymentCommands;
};

const DEPLOYING_NOW = "This App is deploying now. Redeploy once it finishes.";

/** The one next step a row offers, beside Logs: cancel what runs, deploy the live one again, or bring a replaced one back. */
function nextAction({ row, canDeploy, deploying }: Omit<RowState, "commands">) {
    if (!canDeploy) return undefined;
    if (describeStatus("deployment", row.status).busy)
        return { label: "Cancel", run: "stop" as const, held: false, Icon: IconPlayerStopFilled };
    if (row.status === "APPLIED")
        return { label: "Redeploy", run: "redeploy" as const, held: deploying, Icon: IconRefresh };
    if (row.status === "SUPERSEDED")
        return { label: "Roll back", run: "rollBack" as const, held: false, Icon: IconArrowBackUp };
    return undefined;
}

/** The next step as a button: held back with its reason while the App deploys. */
function NextButton({ next, run }: { next: NonNullable<ReturnType<typeof nextAction>>; run: () => Promise<unknown> }) {
    if (!next.held)
        return (
            <Button size="xs" variant="outline" onClick={Actions.handler(run)}>
                {next.label}
            </Button>
        );
    return (
        <Tooltip>
            <TooltipTrigger asChild>
                <Button size="xs" variant="outline" aria-disabled="true">
                    {next.label}
                </Button>
            </TooltipTrigger>
            <TooltipContent>{DEPLOYING_NOW}</TooltipContent>
        </Tooltip>
    );
}

/**
 * The row's actions: on hover, the log and the next step over the row's end, then the menu. On touch screens and
 * phones only the menu shows, in its own column, and it holds every action.
 */
function RowActions(state: RowState) {
    const { row, commands } = state;
    const inline = useRef<HTMLSpanElement>(null);
    // Whether the buttons beside the menu are hidden, read as the menu opens: then the menu offers them too.
    const [compact, setCompact] = useState(false);
    const logs = deploymentPath(row.id);
    const { copy, copied } = shipped(row);
    const next = nextAction(state);
    const run = () => (next ? commands[next.run](row) : Promise.resolve());
    return (
        <span className="row-actions">
            <span className="row-inline" ref={inline}>
                <Button asChild size="xs" variant="outline">
                    <Link href={logs}>Logs</Link>
                </Button>
                {next && <NextButton next={next} run={run} />}
            </span>
            <DropdownMenu onOpenChange={(open) => open && setCompact(inline.current?.offsetParent === null)}>
                <DropdownMenuTrigger asChild>
                    <Button variant="ghost" size="icon" className="xs" aria-label={`More for ${row.appName}`}>
                        <IconDotsFilled />
                    </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                    {compact && (
                        <>
                            <DropdownMenuItem asChild>
                                <Link href={logs}>
                                    <IconFileTextFilled />
                                    Logs
                                </Link>
                            </DropdownMenuItem>
                            {next && (
                                <DropdownMenuItem disabled={next.held} onSelect={Actions.handler(run)}>
                                    <next.Icon />
                                    {next.held ? `${next.label} (deploying now)` : next.label}
                                </DropdownMenuItem>
                            )}
                            <DropdownMenuSeparator />
                        </>
                    )}
                    {copy && (
                        <DropdownMenuItem onSelect={() => void copyText(copy, copied)}>
                            <IconCopyFilled />
                            Copy {copied === "Image" ? "image" : "commit SHA"}
                        </DropdownMenuItem>
                    )}
                    <DropdownMenuItem asChild>
                        <Link href={appPath(row)}>
                            <IconSitemapFilled />
                            Open App on canvas
                        </Link>
                    </DropdownMenuItem>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem onSelect={() => void copyText(cliLogsCommand(row), "CLI command")}>
                        <IconTerminal2Filled />
                        Copy CLI command
                    </DropdownMenuItem>
                </DropdownMenuContent>
            </DropdownMenu>
        </span>
    );
}

/**
 * One Deployment: its state, the App and where it runs, what it shipped and why it stopped, its SHA, who started it
 * and how, how long it took, and when. The row opens its page; the actions cover the row's end on hover. The list hands every row the
 * same commands, so a row draws again only when its own data changes.
 */
export const DeploymentListItem = memo(function DeploymentListItem(state: RowState) {
    const { row } = state;
    const step = deployStep(row.status);
    const why = whyLine(row);
    const { title, whole, source, sourceTitle } = shipped(row);
    return (
        <li className="dep">
            <Glyph status={row.status} />
            <span className="who-app">
                <span className="mark sm">
                    <ProductIcon.app aria-hidden />
                </span>
                <span className="stack-2">
                    <Link href={deploymentPath(row.id)} className={LIST_ROW_LINK}>
                        {row.appName}
                    </Link>
                    <span>
                        {row.projectName} · {environmentLabel(row.environmentName)}
                    </span>
                </span>
            </span>
            <span className="msg">
                {title && <span title={whole}>{title}</span>}
                {why && (
                    <span className="why" title={why}>
                        {why}
                    </span>
                )}
                {step !== undefined && <Steps at={step} imageCopy={row.imageCopy} />}
                <Trigger row={row} className="trig-line" />
            </span>
            <span className="sha" title={sourceTitle}>
                {source}
            </span>
            <Who row={row} />
            <Trigger row={row} />
            <Duration row={row} busy={step !== undefined} />
            <RelativeTime at={row.createdAt} short className="when" />
            <RowActions {...state} />
        </li>
    );
});
