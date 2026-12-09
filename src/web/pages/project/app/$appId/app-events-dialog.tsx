import { IconHistory as HistoryIcon, IconAlertTriangleFilled as WarningIcon } from "@tabler/icons-react";
import { appContracts } from "@/shared/contracts/app";
import { formatRelativeTime } from "@/shared/format/date";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import type { EventInfoModel } from "@/shared/model/event-info.model";
import EmptyState from "@/web/components/custom/empty-state";
import { ErrorBlock } from "@/web/components/custom/error-block";
import {
    Dialog,
    DialogBody,
    DialogContent,
    DialogDescription,
    DialogHeader,
    DialogTitle,
} from "@/web/components/ui/dialog";
import { SkeletonRows } from "@/web/components/ui/skeleton";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { useApiQuery } from "@/web/lib/api/use-api";
import { useDateFormat } from "@/web/lib/hooks/use-date-format";
import { cn } from "@/web/lib/utils/utils";
import { eventNote, eventReasonCode, eventTitle } from "./app-events.utils";

export function AppEventsDialog({
    app,
    open: isOpen,
    onOpenChange: setIsOpen,
}: {
    app: AppExtendedModel;
    open: boolean;
    onOpenChange: (open: boolean) => void;
}) {
    return (
        <Dialog open={isOpen} onOpenChange={setIsOpen}>
            <DialogContent size="lg">
                <DialogHeader>
                    <DialogTitle>{app.name} events</DialogTitle>
                    <DialogDescription>
                        What happened to this App and its Replicas in the last 7 days.
                    </DialogDescription>
                </DialogHeader>
                <DialogBody className="p-0">
                    <AppEventsList appId={app.id} />
                </DialogBody>
            </DialogContent>
        </Dialog>
    );
}

/** Mounted only while the dialog is open, so each opening loads the latest events. */
function AppEventsList({ appId }: { appId: string }) {
    const { data: events, error } = useApiQuery(
        appContracts.listAppEvents,
        { params: { appId } },
        { gcTime: 0, refetchOnMount: "always" },
    );

    if (error) return <ErrorBlock presentation={presentFailure(error)} className="m-6" />;
    if (!events) return <SkeletonRows className="m-6" label="Loading events" />;
    if (events.length === 0) {
        return <EmptyState size="sm" icon={HistoryIcon} title="No events in the last 7 days" className="m-6" />;
    }
    // The server sends them newest first.
    return (
        <ol aria-label="Events" className="divide-y">
            {events.map((event) => (
                <AppEventItem key={event.id} event={event} />
            ))}
        </ol>
    );
}

/** One event: what happened in product words, the time, then what the Compute said and which Replica. */
function AppEventItem({ event }: { event: EventInfoModel }) {
    const { formatDateTime } = useDateFormat();
    const warning = event.type !== "Normal";
    const title = eventTitle(event.reason, event.note);
    // A message that only repeats the title, such as "Container started", is left out.
    const note = eventNote(title, event.note);
    const reasonCode = eventReasonCode(event.reason, title);
    return (
        <li className={cn("flex gap-3 px-6 py-3", warning && "bg-warning/5")}>
            <WarningIcon
                aria-hidden="true"
                className={cn("mt-1 size-4 shrink-0 text-warning", !warning && "invisible")}
            />
            <div className="min-w-0 flex-1 space-y-1">
                <div className="flex items-baseline gap-3">
                    <p className={cn("min-w-0 flex-1 text-heading-14", warning && "text-warning")}>
                        {warning && <span className="sr-only">Warning: </span>}
                        {title}
                    </p>
                    <time
                        dateTime={new Date(event.eventTime).toISOString()}
                        title={formatDateTime(event.eventTime, true)}
                        className="shrink-0 text-copy-13 text-tertiary tabular-nums"
                    >
                        {formatRelativeTime(event.eventTime)}
                    </time>
                </div>
                {note && <p className="wrap-anywhere text-copy-13 text-muted-foreground">{note}</p>}
                <p className="flex flex-wrap items-center gap-x-3 font-mono text-label-12 text-tertiary">
                    {event.replica && <span>Replica {event.replica}</span>}
                    {reasonCode && <span>{reasonCode}</span>}
                    {event.count > 1 && <span className="tabular-nums">{event.count} times</span>}
                </p>
            </div>
        </li>
    );
}
