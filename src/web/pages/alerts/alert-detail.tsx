import {
    IconAlertTriangleFilled,
    IconArrowRight,
    IconBellRingingFilled,
    IconCheck,
    IconChevronLeft,
    IconChevronRight,
    IconCircleCheckFilled,
    IconCircleXFilled,
    IconMailFilled,
} from "@tabler/icons-react";
import type { AlertRow } from "@/shared/contracts/app/alerts";
import { alertKindLabels, splitDetail } from "@/shared/model/alert.model";
import { CopyButton } from "@/web/components/custom/copy-button";
import { RelativeTime } from "@/web/components/custom/relative-time";
import { Button } from "@/web/components/ui/button";
import { Link } from "@/web/components/ui/link";
import { useDateFormat } from "@/web/lib/hooks/use-date-format";
import { usePhoneScreen } from "@/web/lib/hooks/use-project-route";
import { cn } from "@/web/lib/utils/utils";
import {
    type AlertEmailState,
    isRowRead,
    notifiesOnResolve,
    openLabel,
    resolvesWhen,
    splitSubject,
    toneOf,
} from "./alerts.utils";

/** The glyph an Alert row and its head carry: a red cross for what failed, an amber triangle for what needs a look. */
export function AlertGlyph({ row, quiet = false }: { row: AlertRow[]; quiet?: boolean }) {
    return toneOf(row) === "danger" ? (
        <IconCircleXFilled className={cn("a-i", quiet ? "text-ink-4" : "text-danger-text")} aria-hidden />
    ) : (
        <IconAlertTriangleFilled className={cn("a-i", quiet ? "text-ink-4" : "text-warn-text")} aria-hidden />
    );
}

/**
 * The selected Alert: what is wrong and with what, what to do, the raw text behind it, its facts and its short history.
 * An open one can be marked read, which quiets it here and takes it off the Overview and the sidebar's count.
 */
export function AlertDetail({
    row,
    onRead,
    onBack,
    canManageNotifications,
    emails,
}: {
    row: AlertRow[];
    onRead?: () => void;
    onBack: () => void;
    canManageNotifications: boolean;
    emails: AlertEmailState;
}) {
    const [alert, ...also] = row;
    const { summary, technical } = splitDetail(alert.detail);
    return (
        <>
            <Button variant="ghost" size="sm" className="a-back" onClick={onBack}>
                <IconChevronLeft aria-hidden />
                Alerts
            </Button>
            <AlertHead row={row} onRead={onRead} />
            <div className="a-sec">
                <p className="a-what">{summary}</p>
                {also.length > 0 && (
                    <p className="a-also">Also: {also.map(({ kind }) => alertKindLabels[kind]).join(", ")}</p>
                )}
            </div>
            {technical && <AlertTechnical text={technical} />}
            <AlertFacts alert={alert} />
            <AlertTimeline alert={alert} read={isRowRead(row)} />
            <div className="a-foot">
                <IconBellRingingFilled className="i-14" aria-hidden />
                <AlertWhoHears emails={emails} kind={alert.kind} />
                {canManageNotifications && (
                    <Link href="/settings/notifications">
                        Notification settings
                        <IconChevronRight className="i-12" aria-hidden />
                    </Link>
                )}
            </div>
        </>
    );
}

/** Who an Alert of this kind reaches when it opens, and when it resolves if that notifies too. */
function AlertWhoHears({ emails, kind }: { emails: AlertEmailState; kind: AlertRow["kind"] }) {
    const when = notifiesOnResolve(kind) ? "when an Alert opens and when it resolves" : "when an Alert opens";
    const sent = `Fastploy emails owners and admins who have Alert emails on, and posts to Webhooks, ${when}.`;
    if (emails === "off") return <span>Alert emails are off for this Organization.</span>;
    if (emails === "unavailable") return <span>Email isn't set up yet. Alerts show here and on Webhooks.</span>;
    if (emails === "general") return <span>Owners and admins can be emailed {when}.</span>;
    // Held at the longest sentence while the settings load, so the line never grows under the reader.
    return (
        <span className={cn(emails === "loading" && "invisible")} aria-hidden={emails === "loading"}>
            {sent}
        </span>
    );
}

/** The Alert's kind and subject, whether it is open and read and since when, and what to do about it. */
function AlertHead({ row, onRead }: { row: AlertRow[]; onRead?: () => void }) {
    const [alert] = row;
    const subject = splitSubject(alert);
    // On a phone the Alert is the whole screen, so it heads the page.
    const Title = usePhoneScreen() ? "h1" : "h2";
    const read = isRowRead(row);
    const open = !alert.resolvedAt;
    return (
        <div className="a-head">
            <div className="min-w-0 grow">
                <Title className="a-title" tabIndex={-1}>
                    {alertKindLabels[alert.kind]} <span className="subj">· {subject.name}</span>
                </Title>
                <div className="a-chips">
                    {open ? (
                        <span className={cn("chip", toneOf(row) === "danger" ? "chip-danger" : "chip-warn")}>
                            <AlertGlyph row={row} />
                            Open
                        </span>
                    ) : (
                        <span className="chip">
                            <IconCircleCheckFilled className="text-ok-text" aria-hidden />
                            Resolved
                        </span>
                    )}
                    {open && read && <span className="chip chip-plain">Read</span>}
                    <span className="chip chip-plain">
                        <RelativeTime
                            at={alert.resolvedAt ?? alert.openedAt}
                            short
                            lead={open ? "Opened" : "Resolved"}
                        />
                    </span>
                </div>
            </div>
            <div className="actions">
                {open && onRead && (
                    <Button variant="outline" size="sm" onClick={onRead}>
                        {read ? <IconMailFilled aria-hidden /> : <IconCircleCheckFilled aria-hidden />}
                        {read ? "Mark as unread" : "Mark as read"}
                    </Button>
                )}
                <Button variant={open ? "default" : "outline"} size="sm" asChild>
                    <Link href={alert.path}>
                        {openLabel(alert)}
                        <IconArrowRight aria-hidden />
                    </Link>
                </Button>
            </div>
        </div>
    );
}

/** The raw text behind the plain sentence, folded until someone opens it, with a way to copy it. */
function AlertTechnical({ text }: { text: string }) {
    return (
        <div className="a-sec">
            <details className="tech">
                <summary>
                    <IconChevronRight className="i" aria-hidden />
                    Technical details
                </summary>
                <div className="code-wrap">
                    <pre className="code">{text}</pre>
                    <CopyButton value={text} label="Technical details" className="icon-btn sm" />
                </div>
            </details>
        </div>
    );
}

/** What the Alert is, about what, and when it opened and resolved. */
function AlertFacts({ alert }: { alert: AlertRow }) {
    const { formatDateTime } = useDateFormat();
    const subject = splitSubject(alert);
    return (
        <div className="a-sec">
            <dl className="facts a-facts">
                <dt>Kind</dt>
                <dd>{alertKindLabels[alert.kind]}</dd>
                <dt>Subject</dt>
                <dd>
                    <Link href={alert.path} title={openLabel(alert)} className="a-subj-link">
                        <span className="truncate">
                            {subject.name}
                            {subject.where && <span className="muted"> · {subject.where}</span>}
                        </span>
                    </Link>
                </dd>
                <dt>Opened</dt>
                <dd>
                    <span className="tnum">{formatDateTime(alert.openedAt)}</span>
                </dd>
                {alert.resolvedAt && (
                    <>
                        <dt>Resolved</dt>
                        <dd>
                            <span className="tnum">{formatDateTime(alert.resolvedAt)}</span>
                        </dd>
                    </>
                )}
            </dl>
        </div>
    );
}

/** The Alert's own short history: opened, read, resolved. What has not happened yet is dim. */
function AlertTimeline({ alert, read }: { alert: AlertRow; read: boolean }) {
    const { formatDateTime } = useDateFormat();
    const open = !alert.resolvedAt;
    return (
        <div className="a-sec">
            <h3>Timeline</h3>
            <ol className="timeline a-timeline">
                <li className="tl-item">
                    <span className="tl-glyph">
                        <AlertGlyph row={[alert]} />
                    </span>
                    <div className="tl-main">
                        <div className="t">Alert opened</div>
                        <div className="d">{alertKindLabels[alert.kind]}</div>
                    </div>
                    <span className="tl-end">{formatDateTime(alert.openedAt)}</span>
                </li>
                {open &&
                    (read ? (
                        <li className="tl-item">
                            <span className="tl-glyph">
                                <IconCheck className="a-i" aria-hidden />
                            </span>
                            <div className="tl-main">
                                <div className="t">Marked as read</div>
                            </div>
                        </li>
                    ) : (
                        <li className="tl-item pending">
                            <span className="tl-glyph">
                                <span className="ring" />
                            </span>
                            <div className="tl-main">
                                <div className="t">Not read yet</div>
                            </div>
                        </li>
                    ))}
                {alert.resolvedAt ? (
                    <li className="tl-item">
                        <span className="tl-glyph">
                            <IconCircleCheckFilled className="a-i text-ok-text" aria-hidden />
                        </span>
                        <div className="tl-main">
                            <div className="t">Resolved</div>
                        </div>
                        <span className="tl-end">{formatDateTime(alert.resolvedAt)}</span>
                    </li>
                ) : (
                    <li className="tl-item pending">
                        <span className="tl-glyph">
                            <span className="ring" />
                        </span>
                        <div className="tl-main">
                            <div className="t">Not resolved yet</div>
                            <div className="d">{resolvesWhen(alert.kind)}</div>
                        </div>
                    </li>
                )}
            </ol>
        </div>
    );
}
