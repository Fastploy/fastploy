import { IconCircleCheckFilled as CheckIcon } from "@tabler/icons-react";
import { useState } from "react";
import type { AlertRow } from "@/shared/contracts/app/alerts";
import { formatRelativeTime } from "@/shared/format/date";
import { alertKindLabels, splitDetail } from "@/shared/model/alert.model";
import EmptyState from "@/web/components/custom/empty-state";
import { PageSection } from "@/web/components/custom/page-header";
import { TechnicalDetails } from "@/web/components/custom/technical-details";
import { Button } from "@/web/components/ui/button";
import { Link } from "@/web/components/ui/link";
import { LIST_ROW_LINK, ListRow, ListRowGroup } from "@/web/components/ui/list-row";
import { useAlertReads } from "@/web/lib/hooks/use-alerts";
import { useDateFormat } from "@/web/lib/hooks/use-date-format";
import { usePagedItems } from "@/web/lib/hooks/use-paged-items";
import { cn } from "@/web/lib/utils/utils";
import { alertRank, wholeAppId } from "../overview/overview.utils";

/**
 * An App's open Alerts as one row, worst first: a Replica that keeps crashing also fails the App's
 * Deployment, and that is one problem. A Volume's Alerts keep their own row and name.
 */
function byApp(alerts: AlertRow[]): AlertRow[][] {
    const rows = new Map<string, AlertRow[]>();
    for (const alert of alerts) {
        const key = wholeAppId(alert) ?? alert.id;
        rows.set(key, [...(rows.get(key) ?? []), alert]);
    }
    return [...rows.values()].map((row) => row.toSorted((a, b) => alertRank(a.kind) - alertRank(b.kind)));
}

export default function AlertsList({ alerts }: { alerts: AlertRow[] }) {
    const reads = useAlertReads();
    const isRead = (row: AlertRow[]) => row.every(({ read }) => read);
    // Unread first, as they were when the page loaded, so a row marked here stays where it is; newest first within.
    // An Alert that opened since counts as unread.
    const [readAtLoad] = useState(() => new Set(alerts.filter((alert) => alert.read).map(({ id }) => id)));
    const wasRead = (row: AlertRow[]) => Number(row.every(({ id }) => readAtLoad.has(id)));
    const open = byApp(alerts.filter(({ resolvedAt }) => !resolvedAt)).toSorted((a, b) => wasRead(a) - wasRead(b));
    const resolved = alerts.filter(({ resolvedAt }) => resolvedAt).map((alert) => [alert]);
    const unread = open.filter((row) => !isRead(row));
    return (
        <>
            <PageSection
                title="Open"
                actions={
                    unread.length > 0 && (
                        <Button
                            variant="ghost"
                            size="sm"
                            onClick={() =>
                                reads.mark(
                                    unread.flat().map(({ id }) => id),
                                    true,
                                )
                            }
                        >
                            Mark all as read
                        </Button>
                    )
                }
            >
                {open.length === 0 ? (
                    <EmptyState size="sm" icon={CheckIcon} title="Nothing needs attention" />
                ) : (
                    <AlertGroup alerts={open} isRead={isRead} onRead={reads.mark} />
                )}
            </PageSection>
            {resolved.length > 0 && (
                <PageSection title="Resolved">
                    <AlertGroup alerts={resolved} />
                </PageSection>
            )}
        </>
    );
}

function AlertGroup({
    alerts,
    isRead,
    onRead,
}: {
    alerts: AlertRow[][];
    /** Open Alerts only: whether a row is read, and marking it. */
    isRead?: (row: AlertRow[]) => boolean;
    onRead?: (ids: string[], read: boolean) => void;
}) {
    const paged = usePagedItems(alerts);
    return (
        <div>
            <ListRowGroup>
                {paged.items.map((row) => {
                    const [alert, ...also] = row;
                    const read = isRead?.(row);
                    return (
                        <AlertItem
                            key={alert.id}
                            alert={alert}
                            also={also}
                            read={read}
                            onRead={
                                onRead &&
                                (() =>
                                    onRead(
                                        row.map(({ id }) => id),
                                        !read,
                                    ))
                            }
                        />
                    );
                })}
            </ListRowGroup>
            {paged.pager}
        </div>
    );
}

/**
 * One Alert: what is wrong and with what, the fix, and when; the whole row opens the page to fix it on.
 * `also` are the same App's other open Alerts. An open one can be marked read, which quiets it here and takes it
 * off the Overview and the sidebar's count.
 */
function AlertItem({
    alert,
    also,
    read,
    onRead,
}: {
    alert: AlertRow;
    also: AlertRow[];
    read?: boolean;
    onRead?: () => void;
}) {
    const { formatDateTime } = useDateFormat();
    const { summary, technical } = splitDetail(alert.detail);
    const at = alert.resolvedAt ?? alert.openedAt;
    return (
        <ListRow density="comfortable" interactive className="relative flex-col items-start gap-1 md:flex-row md:gap-3">
            <div className="min-w-0 flex-1 space-y-1">
                <Link
                    href={alert.path}
                    title={`${alertKindLabels[alert.kind]} · ${alert.subjectName}`}
                    className={cn("block text-heading-14 md:truncate", read && "text-muted-foreground", LIST_ROW_LINK)}
                >
                    {alertKindLabels[alert.kind]}{" "}
                    <span className="font-normal text-muted-foreground">· {alert.subjectName}</span>
                </Link>
                <p className="text-copy-13 text-muted-foreground">{summary}</p>
                {also.length > 0 && (
                    <p className="text-copy-13 text-tertiary">
                        Also: {also.map(({ kind }) => alertKindLabels[kind]).join(", ")}
                    </p>
                )}
                {technical && <TechnicalDetails className="relative z-raised pt-1">{technical}</TechnicalDetails>}
            </div>
            <time
                dateTime={new Date(at).toISOString()}
                title={[
                    `Opened ${formatDateTime(alert.openedAt)}`,
                    alert.resolvedAt && `Resolved ${formatDateTime(alert.resolvedAt)}`,
                ]
                    .filter(Boolean)
                    .join(" · ")}
                className="shrink-0 text-copy-13 text-tertiary tabular-nums"
            >
                {alert.resolvedAt ? "Resolved " : ""}
                {formatRelativeTime(at)}
            </time>
            {onRead && (
                // As wide as its longer label, so the buttons line up and keep their place when marked.
                <Button
                    variant="ghost"
                    size="sm"
                    className="relative z-raised shrink-0 md:-my-1 md:w-32 md:justify-end max-md:-ml-2"
                    onClick={onRead}
                >
                    {read ? "Mark as unread" : "Mark as read"}
                </Button>
            )}
        </ListRow>
    );
}
