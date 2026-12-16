import {
    IconApi,
    IconArrowBackUp,
    IconBrandGithub,
    IconCheck,
    IconCircleCheckFilled,
    IconCircleXFilled,
    IconCopy,
    IconDots,
    IconFileCode,
    IconLock,
    IconPlayerStopFilled,
    IconRefresh,
    IconRocket,
    IconSettings,
    IconSitemap,
    IconTerminal2,
    IconWebhook,
} from "@tabler/icons-react";
import type { ComponentType } from "react";
import type { DeploymentRow as DeploymentRecord } from "@/shared/contracts/app/deployments";
import { formatClock } from "@/shared/format/date";
import { environmentLabel } from "@/shared/format/environment";
import type { ImageCopy } from "@/shared/model/deployment-info.model";
import { describeStatus } from "@/shared/status/registry";
import { appPath } from "@/shared/utils/dashboard-paths.utils";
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
import { usePermissions } from "@/web/lib/permissions/use-permissions";
import { Actions } from "@/web/lib/utils/actions.utils";
import { deploymentLogsHref } from "@/web/lib/utils/deployment-links.utils";
import { cn } from "@/web/lib/utils/utils";
import { deployStep, deploySteps, stoppedAt } from "./deployment-history.utils";
import { cliLogsCommand, copyText, useRedeploy, useRollBackTo, useStopDeployment } from "./deployment-row-actions";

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
        return { title: row.image, source: digest ?? tag, copy: row.image, copied: "Image", image: true };
    }
    return {
        title: row.gitCommitMessage?.trim().split("\n")[0] || undefined,
        source: row.gitCommitHash?.slice(0, 7),
        copy: row.gitCommitHash ?? undefined,
        copied: "Commit SHA",
        image: false,
    };
}

/** Why a Deployment ended without going live, in one line: where it stopped and the error's first line. */
function whyLine(row: DeploymentListRow) {
    const error = row.errorMessage?.trim().split("\n")[0];
    if (row.status === "ERROR") return `${stoppedAt(row.failedStage)}${error ? ` ${error}` : ""}`;
    if (row.status === "CANCELLED") return error;
    return undefined;
}

/** A Deployment's state as the row's glyph, with its word for the keyboard, the screen reader and the pointer. */
function Glyph({ status, why }: { status: string; why?: string }) {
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
                <button
                    type="button"
                    className="glyph relative z-raised rounded-sm focus-visible:focus-ring"
                    aria-label={why ? `${label}: ${why}` : label}
                >
                    {glyph}
                    <span className="sr-only">{label}</span>
                </button>
            </TooltipTrigger>
            <TooltipContent>{label}</TooltipContent>
        </Tooltip>
    );
}

const TRIGGER_ICONS: Record<string, ComponentType<{ className?: string; "aria-hidden"?: boolean }>> = {
    push: IconBrandGithub,
    deploy: IconRocket,
    redeploy: IconRefresh,
    rollback: IconArrowBackUp,
    cancel: IconArrowBackUp,
    cli: IconTerminal2,
    api: IconApi,
    "deploy-hook": IconWebhook,
    file: IconFileCode,
    vault: IconLock,
    settings: IconSettings,
};

/** What started it, after its icon; a requested rebuild says so. */
function Trigger({ row }: { row: DeploymentListRow }) {
    const text = [row.origin, row.rebuild && "Rebuild"].filter(Boolean).join(" · ");
    if (!text) return <span className="trig" />;
    const Icon = TRIGGER_ICONS[row.trigger] ?? IconRocket;
    return (
        <span className="trig" title={text}>
            <Icon aria-hidden />
            <span className="truncate">{text}</span>
        </span>
    );
}

/** Who started it: their face, with the name on hover and for the screen reader. */
function Who({ name }: { name: string | null }) {
    if (!name) return <span className="who" />;
    return (
        <Tooltip>
            <TooltipTrigger asChild>
                <span className="who relative z-raised">
                    <Avatar name={name} size="sm" />
                    <span className="sr-only">{name}</span>
                </span>
            </TooltipTrigger>
            <TooltipContent>{name}</TooltipContent>
        </Tooltip>
    );
}

/** Where a Deployment under way is: the steps it passed, the one it is in with its clock, the ones to come. */
function Steps({ at, startedAt, imageCopy }: { at: number; startedAt: Date; imageCopy: ImageCopy | null }) {
    const elapsed = useElapsedSeconds(startedAt);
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
                    {index === at && elapsed !== undefined && <span className="tnum">{formatClock(elapsed)}</span>}
                </li>
            ))}
        </ol>
    );
}

/** The row's actions, over its end on hover and focus: the log, the next thing to do, then the rest in a menu. */
function RowActions({ row }: { row: DeploymentListRow }) {
    const { permissions } = usePermissions();
    const canDeploy = permissions?.canWriteApp(row.appId, row.projectId) === true;
    const stop = useStopDeployment();
    const redeploy = useRedeploy();
    const rollBack = useRollBackTo();
    const logs = deploymentLogsHref({ ...row, deploymentId: row.id });
    const { copy, copied } = shipped(row);
    const busy = describeStatus("deployment", row.status).busy;
    return (
        <span className="row-actions">
            <Button asChild size="xs" variant="outline">
                <Link href={logs}>Logs</Link>
            </Button>
            {canDeploy && busy && (
                <Button size="xs" variant="outline" onClick={Actions.handler(() => stop(row))}>
                    Cancel
                </Button>
            )}
            {canDeploy && row.status === "APPLIED" && (
                <Button size="xs" variant="outline" onClick={Actions.handler(() => redeploy(row))}>
                    Redeploy
                </Button>
            )}
            {canDeploy && row.status === "SUPERSEDED" && (
                <Button size="xs" variant="outline" onClick={Actions.handler(() => rollBack(row))}>
                    Roll back
                </Button>
            )}
            <DropdownMenu>
                <DropdownMenuTrigger asChild>
                    <Button variant="ghost" size="icon" className="xs" aria-label={`More for ${row.appName}`}>
                        <IconDots />
                    </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                    {copy && (
                        <DropdownMenuItem onSelect={() => void copyText(copy, copied)}>
                            <IconCopy />
                            Copy {copied === "Image" ? "image" : "commit SHA"}
                        </DropdownMenuItem>
                    )}
                    <DropdownMenuItem asChild>
                        <Link href={appPath(row)}>
                            <IconSitemap />
                            Open App on canvas
                        </Link>
                    </DropdownMenuItem>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem onSelect={() => void copyText(cliLogsCommand(row), "CLI command")}>
                        <IconTerminal2 />
                        Copy CLI command
                    </DropdownMenuItem>
                </DropdownMenuContent>
            </DropdownMenu>
        </span>
    );
}

/**
 * One Deployment: its state, the App and where it runs, what it shipped and why it stopped, its SHA, who started it
 * and how, and when. The row opens its log; the actions cover the row's end on hover.
 */
export function DeploymentListItem({ row }: { row: DeploymentListRow }) {
    const step = deployStep(row.status);
    const why = whyLine(row);
    const { title, source, image } = shipped(row);
    return (
        <li className="dep">
            <Glyph status={row.status} why={why} />
            <span className="who-app">
                <span className="mark sm">
                    <ProductIcon.app aria-hidden />
                </span>
                <span className="stack-2">
                    <Link href={deploymentLogsHref({ ...row, deploymentId: row.id })} className={LIST_ROW_LINK}>
                        {row.appName}
                    </Link>
                    <span>
                        {row.projectName} · {environmentLabel(row.environmentName)}
                    </span>
                </span>
            </span>
            <span className="msg">
                {title && <span title={title}>{title}</span>}
                {why && (
                    <span className="why" title={why}>
                        {why}
                    </span>
                )}
                {step !== undefined && <Steps at={step} startedAt={row.createdAt} imageCopy={row.imageCopy} />}
            </span>
            <span className="sha" title={image ? "Image digest" : (row.gitCommitHash ?? undefined)}>
                {source}
            </span>
            <Who name={row.triggeredBy} />
            <Trigger row={row} />
            <RelativeTime at={row.createdAt} short className="when" />
            <RowActions row={row} />
        </li>
    );
}
