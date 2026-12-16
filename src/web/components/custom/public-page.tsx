import { type ComponentType, type ReactNode, useEffect } from "react";
import { FastployGlyph } from "@/web/components/custom/product-icons";
import { cn } from "@/web/lib/utils/utils";

/*
 * The pages someone reaches outside the dashboard's frame: sign-in, a CLI login, an invitation, a team login and a
 * request for variables (the design's sign-in.html and its siblings). One card on the canvas's dot grid, with one line
 * of public traffic on its way to it, and a quiet footer. The ground and the footer stand from the first frame, so
 * the card arriving moves nothing.
 */

/** The card's width: 380px for sign-in and the CLI, 400px by default, 460px for a request for variables. */
type PublicWidth = "narrow" | "default" | "wide";

const TRAFFIC = "M0 100 H350 Q360 100 360 90 V30 Q360 20 370 20 H760";

export function PublicPage({
    title,
    width = "default",
    footer,
    children,
}: {
    /** The tab's title, before "· Fastploy"; none while the page does not know it yet. */
    title?: string;
    width?: PublicWidth;
    footer?: ReactNode;
    children?: ReactNode;
}) {
    useEffect(() => {
        if (title) document.title = `${title} · Fastploy`;
    }, [title]);
    return (
        <div className="public">
            <div className="pb-ground" aria-hidden="true">
                <svg className="pb-traffic" width="760" height="120" viewBox="0 0 760 120">
                    <path d={TRAFFIC} />
                    <path className="pb-pulse" d={TRAFFIC} />
                </svg>
            </div>
            <main className="pb-main">
                <div className="pb-col" data-width={width === "default" ? undefined : width}>
                    {children}
                </div>
            </main>
            <footer className="pb-foot">{footer}</footer>
        </div>
    );
}

/** The one card of a public page. A part marked `PublicTakeover` inside it stands in for its intro. */
export function PublicCard({ children }: { children: ReactNode }) {
    return <div className="pb-card">{children}</div>;
}

/** What the card opens with, hidden once a `PublicTakeover` below it says what happened instead. */
export function PublicIntro({ children }: { children: ReactNode }) {
    return <div className="pb-intro">{children}</div>;
}

/**
 * A step that replaces the card's intro and form: a notice, a code to enter, an outcome. Outside a public card, such
 * as in the sign-in dialog, it is only its contents.
 */
export function PublicTakeover({ children, className }: { children: ReactNode; className?: string }) {
    return <div className={cn("pb-takeover", className)}>{children}</div>;
}

/** The Fastploy mark and name at the top of a card. */
export function PublicBrand() {
    return (
        <div className="pb-brand">
            <span className="pb-brand-tile">
                <FastployGlyph aria-hidden="true" />
            </span>
            Fastploy
        </div>
    );
}

/** The icon tile a card opens with when it is about one thing: the CLI, a lock, an outcome. */
export function PublicMark({
    icon: Icon,
    tone,
}: {
    icon: ComponentType<{ "aria-hidden"?: boolean | "true" }>;
    tone?: "ok" | "warn" | "danger";
}) {
    return (
        <span className="pb-mark" data-tone={tone}>
            <Icon aria-hidden="true" />
        </span>
    );
}

/** The card's heading and the sentence under it; a step inside a dialog, which has its own title, has only the sentence. */
export function PublicTitle({ title, lede }: { title?: ReactNode; lede?: ReactNode }) {
    return (
        <div>
            {title && <h1>{title}</h1>}
            {lede && <p className="pb-lede">{lede}</p>}
        </div>
    );
}

/** A message in place of a finished or unusable form, with the one link that moves on from it. */
export function PublicNotice({
    message,
    href = "/auth",
    link = "Return to sign in",
}: {
    message: ReactNode;
    href?: string;
    link?: string;
}) {
    return (
        <PublicTakeover className="pb-stack">
            <p className="pb-notice" role="status">
                {message}
            </p>
            <a href={href} className="pb-text-link">
                {link}
            </a>
        </PublicTakeover>
    );
}

/** The footer most public pages share: the docs, and the year. */
export function PublicFooter({ children }: { children?: ReactNode }) {
    return (
        <>
            {children}
            <a href="/docs">Docs</a>
            <span>© {new Date().getFullYear()} Fastploy</span>
        </>
    );
}
