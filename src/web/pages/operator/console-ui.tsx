import {
    IconAlertTriangleFilled,
    IconCheck,
    IconChevronRight,
    IconCircleCheckFilled,
    IconCircleXFilled,
    IconDots,
    IconHelp,
    IconShield,
    IconX,
} from "@tabler/icons-react";
import type { ReactNode } from "react";
import { formatNumber } from "@/shared/format/number";
import { describeStatus } from "@/shared/status/registry";
import { CopyButton } from "@/web/components/custom/copy-button";
import { RelativeTime } from "@/web/components/custom/relative-time";
import { Avatar } from "@/web/components/ui/avatar";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "@/web/components/ui/dropdown-menu";
import { Link } from "@/web/components/ui/link";
import { Loader } from "@/web/components/ui/loader";
import { Skeleton } from "@/web/components/ui/skeleton";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/web/components/ui/tooltip";
import { useDateFormat } from "@/web/lib/hooks/use-date-format";
import { cn } from "@/web/lib/utils/utils";

/** A tooltip on any element, with an optional second line (the design's `data-tip` and `data-tip-sub`). */
export function Tip({ tip, sub, children }: { tip: ReactNode; sub?: ReactNode; children: ReactNode }) {
    return (
        <Tooltip>
            <TooltipTrigger asChild>{children}</TooltipTrigger>
            <TooltipContent>
                {tip}
                {sub && <span className="tip-sub">{sub}</span>}
            </TooltipContent>
        </Tooltip>
    );
}

/** The help mark beside a page title, explaining what the page lists. */
export function HelpDot({ tip, sub }: { tip: string; sub?: string }) {
    return (
        <Tip tip={tip} sub={sub}>
            <button type="button" className="help-dot focus-visible:focus-ring" aria-label={tip}>
                <IconHelp aria-hidden />
            </button>
        </Tip>
    );
}

/** A count as the console writes it, with thousands separated. */
export const fmt = formatNumber;
/** A count and its noun: "1 Server", "3 Servers". */
export const plural = (count: number, word: string) => `${fmt(count)} ${word}${count === 1 ? "" : "s"}`;

export type AnswerTone = "ok" | "warn" | "danger" | "busy";

const ANSWER_MARK: Record<AnswerTone, ReactNode> = {
    ok: <IconCircleCheckFilled className="ok-text" aria-hidden />,
    warn: <IconAlertTriangleFilled className="warn-text" aria-hidden />,
    danger: <IconAlertTriangleFilled className="danger-text" aria-hidden />,
    busy: <Loader tone="accent" />,
};

/**
 * A console page's head (the design's `.page-head`): the title, or the answer a state page leads with, a count beside
 * it, the facts under it and the page's actions at the end. A page whose title waits for its data passes `loading`, so
 * the head keeps its height and nothing below it moves when the words arrive.
 */
export function ConsoleHead({
    title,
    tone,
    count,
    help,
    sub,
    actions,
    loading,
    lead,
}: {
    title?: ReactNode;
    /** A page that answers "is it fine?" (Overview, Platform health): the filled mark before its words. */
    tone?: AnswerTone | null;
    count?: number | string;
    help?: ReactNode;
    sub?: ReactNode;
    actions?: ReactNode;
    loading?: boolean;
    /** One record's picture (a person or an Organization) before its name, the design's `.head-id`. */
    lead?: ReactNode;
}) {
    return (
        <div className="page-head">
            <div className={lead ? "op-head-id" : undefined}>
                {!loading && lead}
                <div>
                    {loading ? (
                        <div className="op-head-skeleton" role="status" aria-label="Loading">
                            <Skeleton className="h-7 w-72 max-w-full" />
                            <Skeleton className="h-4 w-96 max-w-full" />
                        </div>
                    ) : (
                        <>
                            <h1 className={cn(tone !== undefined && "op-answer")}>
                                {tone && ANSWER_MARK[tone]}
                                <span className="op-title">{title}</span>
                                {count !== undefined && <span className="op-count">{count}</span>}
                                {help}
                            </h1>
                            {sub && <div className="sub">{sub}</div>}
                        </>
                    )}
                </div>
            </div>
            {actions && <div className="actions">{actions}</div>}
        </div>
    );
}

/** A page section: its heading, a count beside it and actions at the end, then its card. */
export function ConsoleSection({
    title,
    count,
    actions,
    help,
    children,
    className,
}: {
    title: string;
    count?: ReactNode;
    actions?: ReactNode;
    help?: ReactNode;
    children: ReactNode;
    className?: string;
}) {
    return (
        <section className={cn("section", className)}>
            <div className="section-head">
                <h2>{title}</h2>
                {count !== undefined && count !== "" && <span className="count">{count}</span>}
                {help}
                {actions && <div className="actions">{actions}</div>}
            </div>
            {children}
        </section>
    );
}

/** Facts joined by dots that never end a line when they wrap. */
export function Dots({ items }: { items: (string | false | null | undefined)[] }) {
    return (
        <span className="op-dots">
            <span>
                {items.filter(Boolean).map((item) => (
                    <span key={item as string}>{item}</span>
                ))}
            </span>
        </span>
    );
}

/** A label and value row of a facts card; with `href`, the whole row opens it and ends in a chevron. */
export function Kv({
    label,
    value,
    href,
    plain,
    tip,
}: {
    label: ReactNode;
    value: ReactNode;
    href?: string;
    /** The value in the body face rather than monospace: words, not a number or a code. */
    plain?: boolean;
    tip?: string;
}) {
    const content = (
        <>
            <span>{label}</span>
            <span className={cn("op-val", plain && "op-plain")}>{value}</span>
            {href && <IconChevronRight className="op-chevron" aria-hidden />}
        </>
    );
    const row = href ? (
        <Link href={href} className="op-kv focus-visible:focus-ring">
            {content}
        </Link>
    ) : (
        <div className="op-kv">{content}</div>
    );
    return tip ? <Tip tip={tip}>{row}</Tip> : row;
}

/** An ID in a facts card: cut short, with the whole value one copy away. */
export function IdKv({ label, id }: { label: string; id: string }) {
    return (
        <div className="op-kv">
            <span>{label}</span>
            <span className="op-val op-id" title={id}>
                <span>{id}</span>
            </span>
            <CopyButton value={id} label={label} className="op-copy size-6" />
        </div>
    );
}

export function GroupLabel({ children }: { children: ReactNode }) {
    return <div className="op-group-label">{children}</div>;
}

/** When: relative under a week, then the date; the full date and time is the tooltip. "Never" for no date. */
export function When({ at, className }: { at: Date | string | null | undefined; className?: string }) {
    const { formatDate, formatDateTime } = useDateFormat();
    if (!at) return <span className="op-off">Never</span>;
    const date = new Date(at);
    if (Date.now() - date.getTime() < 7 * 24 * 3600_000) return <RelativeTime at={date} className={className} />;
    return (
        <time dateTime={date.toISOString()} title={formatDateTime(date)} className={className}>
            {formatDate(date)}
        </time>
    );
}

/** A state as a word with its mark (the design's `.status`). */
export function Word({ mark, tone, children }: { mark: ReactNode; tone?: "danger" | "warn"; children: ReactNode }) {
    return (
        <span className={cn("status", tone && `${tone}-text`)}>
            {mark}
            {children}
        </span>
    );
}

const dot = (tone: "ok" | "danger" | "off") => <span className={cn("dot", tone)} aria-hidden />;
const check = <IconCheck className="ok-text" aria-hidden />;
const cross = <IconX aria-hidden />;

/** The marks a state word leads with, for pages with states of their own (an update's run and its steps). */
export const MARKS = {
    off: dot("off"),
    check,
    cross,
    busy: <Loader size="sm" />,
};

/** A Compute's state in the registry's words: Connected, Setup pending, Needs attention, Removing. */
export function ComputeState({ status }: { status: string }) {
    const { label, description } = describeStatus("compute", status);
    const key = status.toUpperCase();
    const word =
        key === "READY" ? (
            <Word mark={dot("ok")}>{label}</Word>
        ) : key === "UNREACHABLE" ? (
            <Word mark={dot("danger")} tone="danger">
                {label}
            </Word>
        ) : (
            <Word mark={<Loader size="sm" tone={key === "DECOMMISSIONING" ? "warn" : "accent"} />}>{label}</Word>
        );
    return (
        <Tip tip={description}>
            <span className="inline-flex">{word}</span>
        </Tip>
    );
}

/** An Organization: Active, or Suspended with the reason on hover. */
export function OrganizationState({ status, reason }: { status: string; reason?: string | null }) {
    if (status !== "SUSPENDED") return <Word mark={dot("ok")}>Active</Word>;
    return (
        <Tip tip="Its members can't sign in" sub={reason ? `Reason: ${reason}` : undefined}>
            <span className="chip chip-warn">Suspended</span>
        </Tip>
    );
}

/** An account: Active, Suspended, or Deleted. */
export function AccountState({ banned, deleted }: { banned: boolean; deleted: boolean }) {
    if (deleted) return <Word mark={dot("off")}>Deleted</Word>;
    if (banned)
        return (
            <Tip tip="They can't sign in">
                <span className="chip chip-danger">Suspended</span>
            </Tip>
        );
    return <Word mark={dot("ok")}>Active</Word>;
}

/** A setting that is on (a check and its word) or off (quiet). */
export function OnOff({ on, onLabel = "On", offLabel = "Off" }: { on: boolean; onLabel?: string; offLabel?: string }) {
    return on ? <Word mark={check}>{onLabel}</Word> : <span className="op-off">{offLabel}</span>;
}

/** Configured, Reachable and the like: a green dot and the word, or a red chip when it is not. */
export function Flag({ ok, yes, no }: { ok: boolean; yes: string; no: string }) {
    return ok ? <Word mark={dot("ok")}>{yes}</Word> : <span className="chip chip-danger">{no}</span>;
}

/**
 * The outcome of a run, a Deployment, an audit entry or an update: a check when it finished, a cross when it failed
 * or was denied, a loader while it runs, a quiet dot when it was replaced or cancelled; in the registry's words.
 */
export function RunState({ status }: { status: string }) {
    const key = status.toUpperCase();
    if (key === "DENIED")
        return (
            <Word mark={cross} tone="danger">
                Denied
            </Word>
        );
    const { label, tone, busy } = describeStatus("operator", status);
    if (busy) return <Word mark={<Loader size="sm" tone={label === "Queued" ? "ink" : "warn"} />}>{label}</Word>;
    if (tone === "success") return <Word mark={check}>{label}</Word>;
    if (tone === "destructive")
        return (
            <Word mark={cross} tone="danger">
                {label}
            </Word>
        );
    return <Word mark={dot("off")}>{label}</Word>;
}

/** The mark an attention row leads with: a warning, a loader, a dot, or a cross for a refused change. */
export function RowMark({ kind }: { kind: "danger" | "pending" | "removing" | "done" | "failed" }) {
    if (kind === "danger") return <IconAlertTriangleFilled className="danger-text" aria-hidden />;
    if (kind === "failed") return <IconCircleXFilled className="danger-text" aria-hidden />;
    if (kind === "pending") return <Loader size="sm" tone="accent" />;
    if (kind === "removing") return <Loader size="sm" />;
    return <span className="dot" aria-hidden />;
}

/** A person or an Organization by name: its generated picture, and the name and the line under it. */
export function IdCell({
    name,
    sub,
    href,
    org,
    mono,
}: {
    name: string;
    sub?: ReactNode;
    href?: string;
    org?: boolean;
    /** The line under the name is a code, such as a slug. */
    mono?: boolean;
}) {
    return (
        <div className="op-idcell">
            <Avatar name={name} className={cn(org && "op-org")} />
            <div className="stack-2">
                {href ? (
                    <Link href={href} title={name}>
                        {name}
                    </Link>
                ) : (
                    <span title={name}>{name}</span>
                )}
                {sub && <span className={cn(mono && "mono")}>{sub}</span>}
            </div>
        </div>
    );
}

/** The ⋯ menu at the end of a console row: always shown, so the place it holds is never empty. */
export function RowMenu({ label, children }: { label: string; children: ReactNode }) {
    return (
        <div className="row-actions">
            <DropdownMenu>
                <Tip tip={label}>
                    <DropdownMenuTrigger asChild>
                        <button type="button" className="icon-btn sm focus-visible:focus-ring" aria-label={label}>
                            <IconDots aria-hidden />
                        </button>
                    </DropdownMenuTrigger>
                </Tip>
                <DropdownMenuContent align="end" className="w-56">
                    {children}
                </DropdownMenuContent>
            </DropdownMenu>
        </div>
    );
}

/** The signed-in platform role, at the end of the top bar, with what it may do on hover. */
export function RoleChip({ role, email, canManage }: { role: string; email: string; canManage: boolean }) {
    return (
        <Tip
            tip={`Signed in as ${email}`}
            sub={
                canManage
                    ? "Each change asks for a reason and your 2FA code, and goes to the Audit log"
                    : "This role reads the console and can't make changes"
            }
        >
            <button type="button" className="chip chip-sq focus-visible:focus-ring">
                <IconShield aria-hidden />
                {role}
            </button>
        </Tip>
    );
}
