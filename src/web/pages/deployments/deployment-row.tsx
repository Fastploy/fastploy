import { IconCheck, IconFileText, IconGitCommit, IconPackage } from "@tabler/icons-react";
import type { DeploymentRow as DeploymentRecord } from "@/shared/contracts/app/deployments";
import { formatClock, formatRelativeTime } from "@/shared/format/date";
import { environmentLabel } from "@/shared/format/environment";
import type { ImageCopy } from "@/shared/model/deployment-info.model";
import { appPath } from "@/shared/utils/dashboard-paths.utils";
import { imageDeploymentSource } from "@/shared/utils/image-reference.utils";
import { CopyButton } from "@/web/components/custom/copy-button";
import { Button } from "@/web/components/ui/button";
import { Link } from "@/web/components/ui/link";
import { LIST_ROW_LINK } from "@/web/components/ui/list-row";
import { StatusBadge } from "@/web/components/ui/status-badge";
import { useDateFormat } from "@/web/lib/hooks/use-date-format";
import { useElapsedSeconds } from "@/web/lib/hooks/use-elapsed-seconds";
import { deploymentLogsHref } from "@/web/lib/utils/deployment-links.utils";
import { cn } from "@/web/lib/utils/utils";
import { deployStep, deploySteps, stoppedAt } from "./deployment-history.utils";

/** A Deployment as its row shows it: what started it and who, and whether someone asked to rebuild. */
export type DeploymentListRow = DeploymentRecord & {
    /** What started it and who, such as "Push to main by alex". */
    origin?: string;
    /** Someone asked to build it again rather than reuse an image of the same commit. */
    rebuild: boolean;
};

/** What a Deployment shipped: the commit's first line and short SHA, or the image's tag and short digest. */
function shipped(row: DeploymentListRow) {
    if (row.image) {
        const { tag, digest } = imageDeploymentSource(row.image, row.imageDigest);
        return { title: row.image, source: digest ?? tag, copy: row.image, label: "image", image: true };
    }
    return {
        title: row.gitCommitMessage?.trim().split("\n")[0] || undefined,
        source: row.gitCommitHash?.slice(0, 7),
        copy: row.gitCommitHash ?? undefined,
        label: "commit SHA",
        image: false,
    };
}

/** The commit or image line, with the SHA or digest that copies on hover. */
function ShippedLine({ row }: { row: DeploymentListRow }) {
    const { title, source, copy, label, image } = shipped(row);
    if (!title && !source) return null;
    const Icon = image ? IconPackage : IconGitCommit;
    return (
        <p className="group/source flex min-w-0 items-center gap-2 text-copy-13 text-foreground">
            <Icon className="size-4 shrink-0 text-tertiary" aria-hidden="true" />
            {title && (
                <span className="min-w-0 truncate" title={title}>
                    {title}
                </span>
            )}
            {source && (
                <span className="relative z-raised flex shrink-0 items-center gap-1">
                    <span className="font-mono text-label-12 text-muted-foreground" title={copy}>
                        {source}
                    </span>
                    <CopyButton
                        value={copy ?? source}
                        label={label}
                        className="size-5 opacity-0 transition-opacity duration-fast group-hover/source:opacity-100 focus-visible:opacity-100 [&_svg]:size-3"
                    />
                </span>
            )}
        </p>
    );
}

/** Where a Deployment under way is: the steps it passed, the one it is in with its clock, the ones to come. */
function Steps({ at, startedAt, imageCopy }: { at: number; startedAt: Date; imageCopy: ImageCopy | null }) {
    const elapsed = useElapsedSeconds(startedAt);
    return (
        <ol aria-label="Progress" className="flex flex-wrap items-center gap-x-3 gap-y-1 text-label-12">
            {deploySteps(imageCopy).map((step, index) => (
                <li
                    key={step}
                    aria-current={index === at ? "step" : undefined}
                    className={cn(
                        "flex items-center gap-1",
                        index < at && "text-muted-foreground",
                        index === at && "text-info",
                        index > at && "text-tertiary",
                    )}
                >
                    {index < at && <IconCheck className="size-3" aria-hidden="true" />}
                    {step}
                    {index === at && elapsed !== undefined && (
                        <span className="font-mono tabular-nums">{formatClock(elapsed)}</span>
                    )}
                </li>
            ))}
        </ol>
    );
}

/** A failed Deployment says where it stopped and why, and opens its log. */
function Failure({ row }: { row: DeploymentListRow }) {
    return (
        <div className="relative z-raised mt-3 flex flex-col gap-3 rounded-md border border-danger/30 bg-danger/5 p-3 md:flex-row md:items-center">
            <p className="min-w-0 flex-1 text-copy-13 text-foreground">
                <span className="text-danger">{stoppedAt(row.failedStage)}</span>{" "}
                {row.errorMessage?.trim().split("\n")[0]}
            </p>
            <Button size="sm" variant="outline" className="self-start md:self-auto" asChild>
                <Link href={deploymentLogsHref({ ...row, deploymentId: row.id })}>
                    <IconFileText aria-hidden="true" /> Logs
                </Link>
            </Button>
        </div>
    );
}

/** When it started, with the full time on hover. */
function Timing({ row }: { row: DeploymentListRow }) {
    const { formatDateTime } = useDateFormat();
    return (
        <span
            className="shrink-0 text-copy-13 tabular-nums text-muted-foreground md:text-right"
            title={formatDateTime(row.createdAt)}
        >
            {formatRelativeTime(new Date(row.createdAt))}
        </span>
    );
}

/**
 * One Deployment: its status, App and where it runs, what it shipped and who started it, its progress while under
 * way and why it stopped when it failed. The row opens the App's Deployments; Logs opens this one's log.
 */
export function DeploymentListItem({ row }: { row: DeploymentListRow }) {
    const step = deployStep(row.status);
    const failed = row.status === "ERROR";
    return (
        <li className="relative px-4 py-3 transition-colors duration-fast hover:bg-surface-hover">
            <div className="flex flex-col gap-2 md:flex-row md:items-start md:gap-4">
                <StatusBadge object="deployment" status={row.status} className="self-start justify-center md:w-24" />
                <div className="min-w-0 flex-1 space-y-1">
                    <p className="flex min-w-0 flex-wrap items-baseline gap-x-2">
                        <Link
                            href={appPath({ ...row, tab: "deployments" })}
                            className={cn("truncate text-label-14 text-foreground", LIST_ROW_LINK)}
                        >
                            {row.appName}
                        </Link>
                        <span className="text-copy-13 text-muted-foreground">
                            {row.projectName} · {environmentLabel(row.environmentName)}
                        </span>
                    </p>
                    <ShippedLine row={row} />
                    {(row.origin || row.rebuild) && (
                        <p className="text-copy-13 text-muted-foreground">
                            {[row.origin, row.rebuild && "Rebuild"].filter(Boolean).join(" · ")}
                        </p>
                    )}
                    {step !== undefined && <Steps at={step} startedAt={row.createdAt} imageCopy={row.imageCopy} />}
                </div>
                <div className="flex items-start gap-3 md:gap-4">
                    <Timing row={row} />
                    {!failed && (
                        <Button
                            asChild
                            variant="ghost"
                            size="sm"
                            className="relative z-raised ml-auto text-muted-foreground hover:text-foreground md:ml-0"
                        >
                            <Link href={deploymentLogsHref({ ...row, deploymentId: row.id })}>Logs</Link>
                        </Button>
                    )}
                </div>
            </div>
            {failed && <Failure row={row} />}
        </li>
    );
}
