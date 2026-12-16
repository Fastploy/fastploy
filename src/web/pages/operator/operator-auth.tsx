import type { ComponentType, ReactNode } from "react";
import { FastployGlyph } from "@/web/components/custom/product-icons";
import { Link } from "@/web/components/ui/link";
import { Skeleton } from "@/web/components/ui/skeleton";
import { cn } from "@/web/lib/utils/utils";

/** The public traffic line of the auth ground: one run toward the card, its pulses marching to it. */
const TRAFFIC = "M0 100 H350 Q360 100 360 90 V30 Q360 20 370 20 H760";

/**
 * A console page that stands alone (claiming the platform, joining its team): the canvas's dot grid behind one card
 * with the brand, a mark, the title and what follows, as the design's auth pages.
 */
export function OperatorAuthCard({
    icon: Icon,
    tone,
    title,
    lede,
    children,
    loading,
}: {
    icon?: ComponentType<{ "aria-hidden"?: boolean }>;
    tone?: "ok";
    title?: string;
    lede?: ReactNode;
    children?: ReactNode;
    /** While the account loads: the card at its own size, so nothing moves when it fills in. */
    loading?: boolean;
}) {
    return (
        <div className="operator op-auth">
            <div className="op-auth-ground" aria-hidden>
                <svg className="op-auth-traffic" width="760" height="120" viewBox="0 0 760 120" aria-hidden>
                    <path d={TRAFFIC} />
                    <path className="op-pulse" d={TRAFFIC} />
                </svg>
            </div>
            <main className="op-auth-main">
                <div className="op-auth-card">
                    <div className="op-brand-row">
                        <span className="op-brand-tile">
                            <FastployGlyph aria-hidden />
                        </span>
                        Fastploy
                    </div>
                    {loading ? (
                        <div className="grid gap-3" role="status" aria-label="Loading">
                            <Skeleton className="size-10 rounded-lg" />
                            <Skeleton className="h-6 w-56" />
                            <Skeleton className="h-4 w-full" />
                            <Skeleton className="h-9 w-full" />
                        </div>
                    ) : (
                        <>
                            {Icon && (
                                <div className={cn("op-head-mark", tone)}>
                                    <Icon aria-hidden />
                                </div>
                            )}
                            <div>
                                <h1>{title}</h1>
                                {lede && <p className="op-lede">{lede}</p>}
                            </div>
                            {children}
                        </>
                    )}
                </div>
            </main>
            <footer className="op-auth-foot">
                <Link href="/docs">Docs</Link>
                <Link href="/auth">Sign in</Link>
            </footer>
        </div>
    );
}
